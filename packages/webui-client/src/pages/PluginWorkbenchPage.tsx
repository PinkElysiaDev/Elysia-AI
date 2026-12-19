import type {
  ControlPlaneConfigPatchResult,
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Code2,
  Copy,
  Eye,
  Filter,
  Loader2,
  Lock,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import { McpInspectorPanel } from '../components/McpInspectorPanel.tsx'
import { PluginScopeFilterPanel } from '../components/PluginScopeFilterPanel.tsx'
import { PluginUiHost } from '../components/PluginUiHost.tsx'
import { SandboxAppSessionPane } from '../components/SandboxAppSessionPane.tsx'
import { SchemaForm, type SchemaFormNotifyFn } from '../components/schema-form/index.ts'
import { coerceEntryFilterAst, summarizePluginScope } from '../lib/filter-preset-codec.ts'
import { getPluginCategoryMeta } from '../lib/plugin-categories.ts'
import { isPluginIdMatchingPackage } from '../lib/router.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  isConfigConflictError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import { ChannelsPage } from './ChannelsPage.tsx'
import { FiltersPage } from './FiltersPage.tsx'
import { MemoryPage } from './MemoryPage.tsx'
import { PermissionsPage } from './PermissionsPage.tsx'

const JSON_INDENT_SPACES = 2
const JSON_TEXTAREA_ROWS = 16
const INITIAL_DUPLICATE_SUFFIX = 2
const DEFAULT_ENTRY_ID_FALLBACK = 'plugin'
const NON_ID_CHARS = /[^a-zA-Z0-9._:-]+/g
const DEFAULT_SLOT_ORDER = Number.MAX_SAFE_INTEGER

const PLUGIN_PACKAGE_RUNTIME = '@elysia-ai/plugin-runtime'
const PLUGIN_PACKAGE_MCP = '@elysia-ai/plugin-mcp'
const PLUGIN_PACKAGE_MEMORY = '@elysia-ai/plugin-memory'

const INFRASTRUCTURE_PLUGIN_PACKAGES: ReadonlySet<string> = new Set([
  '@elysia-ai/plugin-webui',
  '@elysia-ai/plugin-database',
  PLUGIN_PACKAGE_RUNTIME,
  '@elysia-ai/plugin-agent',
  '@elysia-ai/plugin-bot-agent',
])

const TAB_CONFIG = 'config'
const TAB_SCOPE = 'scope'
const TAB_FILTERS = 'filters'
const TAB_PERMISSIONS = 'permissions'
const TAB_CHANNELS = 'channels'
const TAB_INSPECTOR = 'inspector'
const TAB_MEMORY = 'memory'
const APP_TAB_PREFIX = 'app:'

const CONFIG_TAB_LABEL = '插件配置'
const SCOPE_TAB_LABEL = '生效范围与过滤'

const TONE_OK_CLASS =
  'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
const TONE_DANGER_CLASS =
  'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
const TONE_WARN_CLASS =
  'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
const TONE_INFO_CLASS =
  'border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]'
const TONE_NEUTRAL_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]'

const VIEW_MODE_ACTIVE_CLASS =
  'bg-[var(--studio-surface)] text-[var(--studio-accent-ink)] font-medium shadow-xs'
const VIEW_MODE_IDLE_CLASS = 'text-[var(--studio-ink-secondary)]'

const FULL_WIDTH_TABS: ReadonlySet<string> = new Set([
  TAB_FILTERS,
  TAB_PERMISSIONS,
  TAB_CHANNELS,
  TAB_INSPECTOR,
  TAB_MEMORY,
])

const SCOPE_TAB_DESCRIPTOR: WorkbenchTabDescriptor = {
  id: TAB_SCOPE,
  label: SCOPE_TAB_LABEL,
}

type EditorViewMode = 'visual' | 'schema' | 'json'

interface WorkbenchTabDescriptor {
  readonly id: string
  readonly label: string
  readonly mcpApp?: McpAppManifestEntry
}

interface NoticeState {
  readonly tone: 'info' | 'success' | 'warn' | 'error'
  readonly message: string
}

/** Props accepted by {@link PluginWorkbenchPage}. */
export interface PluginWorkbenchPageProps {
  /** Canonical npm package name or entry ID rendered in this dedicated page. */
  readonly pluginOrEntryId: string
  /** Optional active entry ID synced from URL query string (`?entry=...`). */
  readonly activeEntryId?: string
  /** Optional active tab ID synced from URL query string (`?tab=...`). */
  readonly activeTab?: string
  /** Optional control plane RPC client override (defaults to `defaultRpcClient`). */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write mutations when viewing as a read-only `observer` principal. */
  readonly isReadOnly?: boolean
  /** Registered MCP Apps from `GET /api/manifest`. */
  readonly mcpApps?: readonly McpAppManifestEntry[]
  /** Registered UI slot descriptors from `GET /api/manifest`. */
  readonly slots?: readonly WebuiSlotRegistration[]
  /** Callback invoked when the operator selects a different plugin instance entry. */
  readonly onSelectEntry?: (entryId: string) => void
  /** Callback invoked when the operator switches workbench tabs. */
  readonly onSelectTab?: (tabId: string) => void
  /** Callback navigating back to the pure Plugins Hub catalog. */
  readonly onNavigateToPluginsHub?: () => void
  /** Callback forwarded to sandboxed apps requesting `ui/open-route`. */
  readonly onOpenRoute?: (route: string) => void
  /** Callback forwarding diagnostic inspection payloads to the host Inspector drawer. */
  readonly onInspect?: (title: string, payload: unknown) => void
}

function deriveSuggestedEntryId(packageName: string, existingIds: readonly string[]): string {
  const base =
    packageName
      .replace(/^@elysia-ai\/plugin-/, '')
      .replace(/^@[^/]+\/elysia-ai-plugin-/, '')
      .replace(/^elysia-ai-plugin-/, '')
      .replace(NON_ID_CHARS, '-')
      .replace(/^-+|-+$/g, '') || DEFAULT_ENTRY_ID_FALLBACK
  if (!existingIds.includes(base)) return base
  let suffix = INITIAL_DUPLICATE_SUFFIX
  while (existingIds.includes(`${base}-${String(suffix)}`)) suffix += 1
  return `${base}-${String(suffix)}`
}

function getStatusPillClass(status: ControlPlanePluginEntryView['status']): string {
  if (status === 'active') return TONE_OK_CLASS
  if (status === 'failed') return TONE_DANGER_CLASS
  if (status === 'pending' || status === 'loading') return TONE_WARN_CLASS
  return TONE_NEUTRAL_CLASS
}

function shouldShowScopeTab(
  detail: PluginsGetDetailOutput,
  selectedEntry: ControlPlanePluginEntryView | null,
): boolean {
  if (selectedEntry === null) return false
  if (INFRASTRUCTURE_PLUGIN_PACKAGES.has(detail.packageName)) return false
  return detail.manifest.category !== 'llm' || Boolean(selectedEntry.filter)
}

function resolvePluginWorkspaceApps(
  detail: PluginsGetDetailOutput,
  mcpApps: readonly McpAppManifestEntry[] | undefined,
  slots: readonly WebuiSlotRegistration[] | undefined,
): readonly {
  readonly app: McpAppManifestEntry
  readonly title: string
  readonly order: number
}[] {
  if (!mcpApps || mcpApps.length === 0) return []
  const matched = mcpApps
    .filter(
      (app) =>
        isPluginIdMatchingPackage(app.pluginId, detail.packageName) &&
        app.entryUrl !== detail.customConfigEntryUrl,
    )
    .map((app) => {
      const slot = slots?.find(
        (item) =>
          item.mcpAppId === app.appId &&
          isPluginIdMatchingPackage(item.pluginId, detail.packageName),
      )
      return {
        app,
        title: slot?.title || app.title,
        order: slot?.order ?? DEFAULT_SLOT_ORDER,
      }
    })
  matched.sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order
    return left.app.appId.localeCompare(right.app.appId)
  })
  return matched
}

function buildWorkbenchTabs(
  detail: PluginsGetDetailOutput,
  selectedEntry: ControlPlanePluginEntryView | null,
  workspaceApps: ReturnType<typeof resolvePluginWorkspaceApps>,
): { readonly tabs: readonly WorkbenchTabDescriptor[]; readonly defaultTabId: string } {
  const optionalScopeTabs = selectedEntry !== null ? [SCOPE_TAB_DESCRIPTOR] : []
  if (detail.packageName === PLUGIN_PACKAGE_RUNTIME) {
    return {
      defaultTabId: TAB_CONFIG,
      tabs: [
        { id: TAB_CONFIG, label: '基础配置' },
        { id: TAB_FILTERS, label: '过滤器规则' },
        { id: TAB_PERMISSIONS, label: '权限矩阵' },
        { id: TAB_CHANNELS, label: '频道与路由' },
      ],
    }
  }
  if (detail.packageName === PLUGIN_PACKAGE_MCP) {
    return {
      defaultTabId: TAB_INSPECTOR,
      tabs: [
        { id: TAB_INSPECTOR, label: 'MCP 服务与工具检查器' },
        { id: TAB_CONFIG, label: '服务器连接配置' },
        ...optionalScopeTabs,
      ],
    }
  }
  if (detail.packageName === PLUGIN_PACKAGE_MEMORY) {
    return {
      defaultTabId: TAB_CONFIG,
      tabs: [
        { id: TAB_CONFIG, label: CONFIG_TAB_LABEL },
        { id: TAB_MEMORY, label: '记忆浏览器' },
        ...optionalScopeTabs,
      ],
    }
  }
  if (workspaceApps.length > 0) {
    return {
      defaultTabId: TAB_CONFIG,
      tabs: [
        { id: TAB_CONFIG, label: CONFIG_TAB_LABEL },
        ...optionalScopeTabs,
        ...workspaceApps.map((entry) => ({
          id: `${APP_TAB_PREFIX}${entry.app.appId}`,
          label: entry.title,
          mcpApp: entry.app,
        })),
      ],
    }
  }
  if (shouldShowScopeTab(detail, selectedEntry)) {
    return {
      defaultTabId: TAB_CONFIG,
      tabs: [{ id: TAB_CONFIG, label: CONFIG_TAB_LABEL }, SCOPE_TAB_DESCRIPTOR],
    }
  }
  return {
    defaultTabId: TAB_CONFIG,
    tabs: [{ id: TAB_CONFIG, label: CONFIG_TAB_LABEL }],
  }
}

function getNoticeToneClass(tone: NoticeState['tone']): string {
  if (tone === 'success') return TONE_OK_CLASS
  if (tone === 'error') return TONE_DANGER_CLASS
  if (tone === 'warn') return TONE_WARN_CLASS
  return TONE_INFO_CLASS
}

function ServiceDependencyBadges(props: {
  readonly services: PluginsGetDetailOutput['manifest']['services']
}): JSX.Element | null {
  const { services } = props
  if (
    services.provide.length === 0 &&
    services.inject.length === 0 &&
    services.optional.length === 0
  ) {
    return null
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px] studio-mono">
      {services.provide.map((serviceName) => (
        <span
          key={`provide-${serviceName}`}
          className={`px-2 py-0.5 rounded border ${TONE_OK_CLASS}`}
        >
          提供 ctx.{serviceName}
        </span>
      ))}
      {services.inject.map((serviceName) => (
        <span
          key={`inject-${serviceName}`}
          className={`px-2 py-0.5 rounded border ${TONE_INFO_CLASS}`}
        >
          依赖 ctx.{serviceName}
        </span>
      ))}
      {services.optional.map((serviceName) => (
        <span
          key={`opt-${serviceName}`}
          className={`px-2 py-0.5 rounded border ${TONE_NEUTRAL_CLASS}`}
        >
          可选 ctx.{serviceName}
        </span>
      ))}
    </div>
  )
}

function WorkbenchHeaderActions(props: {
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly isReloading: boolean
  readonly onRefresh: () => void
  readonly onToggleEnabled: () => void
  readonly onReload: () => void
  readonly onRequestUninstall: () => void
}): JSX.Element {
  const { detail, activeEntry } = props
  const canUninstall = !props.isReadOnly && detail.isInstalled && !detail.isProtected
  const toggleTitle = detail.isProtected
    ? '核心底座插件受系统保护，禁止停用'
    : activeEntry?.enabled
      ? '停用此实例'
      : '启用此实例'

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {activeEntry !== null ? (
        <button
          type="button"
          disabled={props.isReadOnly || detail.isProtected || props.isToggling}
          title={toggleTitle}
          onClick={props.onToggleEnabled}
          className={`inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded border cursor-pointer disabled:opacity-50 ${
            activeEntry.enabled
              ? TONE_OK_CLASS
              : 'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)]'
          }`}
        >
          {detail.isProtected ? (
            <Lock className="w-3.5 h-3.5" />
          ) : (
            <Power className="w-3.5 h-3.5" />
          )}
          {activeEntry.enabled ? '已启用' : '已停用'}
        </button>
      ) : null}
      {activeEntry !== null && !props.isReadOnly ? (
        <button
          type="button"
          disabled={props.isReloading}
          onClick={props.onReload}
          className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${props.isReloading ? 'animate-spin' : ''}`} />
          重载
        </button>
      ) : null}
      {canUninstall ? (
        <button
          type="button"
          onClick={props.onRequestUninstall}
          className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] hover:border-[var(--studio-danger-border)] cursor-pointer"
        >
          卸载插件包
        </button>
      ) : null}
      <button
        type="button"
        onClick={props.onRefresh}
        className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        <RefreshCw className="w-3.5 h-3.5" />
        刷新状态
      </button>
    </div>
  )
}

function WorkbenchHeaderBar(props: {
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly canShowScopePill: boolean
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly isReloading: boolean
  readonly onNavigateBack?: () => void
  readonly onRefresh: () => void
  readonly onToggleEnabled: () => void
  readonly onReload: () => void
  readonly onRequestUninstall: () => void
  readonly onOpenScopeTab: () => void
}): JSX.Element {
  const { detail, activeEntry } = props
  const categoryMeta = getPluginCategoryMeta(detail.manifest.category)
  const CategoryIcon = categoryMeta.icon

  return (
    <div className="px-6 py-4 bg-[var(--studio-surface)] studio-hairline-b space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          {props.onNavigateBack ? (
            <button
              type="button"
              onClick={props.onNavigateBack}
              className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              返回插件中心
            </button>
          ) : null}
          <div className="w-9 h-9 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] flex items-center justify-center shrink-0 overflow-hidden">
            {detail.iconDataUrl ? (
              <img src={detail.iconDataUrl} alt="" className="w-6 h-6 object-contain" />
            ) : (
              <CategoryIcon className="w-4 h-4 text-[var(--studio-accent)]" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-[var(--studio-ink-primary)] truncate">
                {detail.manifest.displayName}
              </h2>
              <span className="text-xs studio-mono text-[var(--studio-ink-muted)]">
                v{detail.version}
              </span>
              <span className="px-1.5 py-0.5 text-[10px] rounded bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)]">
                {categoryMeta.label}
              </span>
              {detail.isOfficial ? (
                <span
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border ${TONE_OK_CLASS}`}
                >
                  <ShieldCheck className="w-3 h-3" />
                  官方
                </span>
              ) : null}
              {detail.isProtected ? (
                <span
                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border ${TONE_WARN_CLASS}`}
                >
                  <Lock className="w-3 h-3" />
                  核心保护
                </span>
              ) : null}
              {activeEntry !== null ? (
                <span
                  className={`px-1.5 py-0.5 text-[10px] rounded border uppercase studio-mono ${getStatusPillClass(activeEntry.status)}`}
                >
                  {activeEntry.status}
                </span>
              ) : null}
              {props.canShowScopePill && activeEntry !== null ? (
                <button
                  type="button"
                  data-testid="plugin-header-scope-pill"
                  onClick={props.onOpenScopeTab}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] rounded-full border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)] hover:border-[var(--studio-accent)] hover:text-[var(--studio-accent-ink)] cursor-pointer"
                >
                  <Filter className="w-3 h-3" />
                  生效范围：{summarizePluginScope(coerceEntryFilterAst(activeEntry.filter))}
                </button>
              ) : null}
            </div>
            <div className="text-xs text-[var(--studio-ink-secondary)] flex flex-wrap items-center gap-2">
              <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)]">
                {detail.packageName}
              </span>
              {detail.description ? <span>· {detail.description}</span> : null}
            </div>
          </div>
        </div>

        <WorkbenchHeaderActions
          detail={detail}
          activeEntry={activeEntry}
          isReadOnly={props.isReadOnly}
          isToggling={props.isToggling}
          isReloading={props.isReloading}
          onRefresh={props.onRefresh}
          onToggleEnabled={props.onToggleEnabled}
          onReload={props.onReload}
          onRequestUninstall={props.onRequestUninstall}
        />
      </div>

      <ServiceDependencyBadges services={detail.manifest.services} />
    </div>
  )
}

function WorkbenchTabStrip(props: {
  readonly tabs: readonly WorkbenchTabDescriptor[]
  readonly activeTabId: string
  readonly onSelectTab: (tabId: string) => void
}): JSX.Element | null {
  if (props.tabs.length <= 1) return null
  return (
    <div
      role="tablist"
      aria-label="插件工作台标签页"
      data-testid="plugin-workbench-tabs"
      className="px-6 flex items-center gap-1 overflow-x-auto bg-[var(--studio-surface)] studio-hairline-b"
    >
      {props.tabs.map((tab) => {
        const isSelected = tab.id === props.activeTabId
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isSelected}
            onClick={() => props.onSelectTab(tab.id)}
            className={`px-3.5 py-2.5 text-xs whitespace-nowrap border-b-2 transition-colors cursor-pointer ${
              isSelected
                ? 'border-[var(--studio-accent)] text-[var(--studio-accent-ink)] font-semibold bg-[var(--studio-accent-soft)]'
                : 'border-transparent text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]'
            }`}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

function UnconfiguredPluginCard(props: {
  readonly packageName: string
  readonly displayName: string
  readonly isReadOnly: boolean
  readonly isCreating: boolean
  readonly onCreate: (entryId: string) => void
}): JSX.Element {
  const [entryId, setEntryId] = useState(() => deriveSuggestedEntryId(props.packageName, []))
  return (
    <div className="p-6 rounded-lg border border-dashed border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] space-y-3">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-[var(--studio-ink-primary)]">
          该插件尚未添加到当前配置文件
        </h3>
        <p className="text-xs text-[var(--studio-ink-secondary)]">
          「{props.displayName}
          」已安装到本地工作区。创建一个配置实例后，即可在下方可视化面板编辑参数并自动生效。
        </p>
      </div>
      {!props.isReadOnly ? (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            aria-label="新实例 ID"
            value={entryId}
            onChange={(event) => setEntryId(event.target.value)}
            placeholder="输入实例 ID（如 llm-main）"
            className="h-8 w-56 px-2.5 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)]"
          />
          <button
            type="button"
            disabled={props.isCreating || entryId.trim().length === 0}
            onClick={() => props.onCreate(entryId.trim())}
            className="inline-flex items-center gap-1.5 h-8 px-3.5 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {props.isCreating ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Plus className="w-3.5 h-3.5" />
            )}
            创建并启用实例
          </button>
        </div>
      ) : null}
    </div>
  )
}

function PreviewImpactBanner(props: {
  readonly preview: ControlPlaneConfigPatchResult
  readonly onRequestRestart?: () => void
  readonly isRestarting?: boolean
  readonly isApplied?: boolean
}): JSX.Element {
  const { preview } = props
  const toneClass = preview.restartRequired
    ? 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
    : 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
  return (
    <div
      role="status"
      data-testid="plugin-config-impact-banner"
      className={`px-4 py-2.5 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-3 ${toneClass}`}
    >
      <div className="space-y-0.5">
        <div className="font-semibold flex items-center gap-2">
          <span>
            {props.isApplied ? '配置已保存生效' : '变更影响预演'} · {preview.level}
          </span>
          {preview.restartRequired ? <span>（需受控重启进程以完全生效）</span> : null}
        </div>
        <div className="opacity-85 studio-mono text-[11px]">
          变更字段：
          {preview.changedPointers.length > 0 ? preview.changedPointers.join(', ') : '无实质差异'}
          {preview.affectedEntryIds.length > 0
            ? ` · 受影响实例：${preview.affectedEntryIds.join(', ')}`
            : ''}
        </div>
      </div>
      {props.isApplied && preview.restartRequired && props.onRequestRestart ? (
        <button
          type="button"
          disabled={props.isRestarting}
          onClick={props.onRequestRestart}
          className="inline-flex items-center gap-1.5 h-7 px-3 rounded border border-[var(--studio-warn-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer disabled:opacity-50"
        >
          <RotateCcw className="w-3 h-3" />
          {props.isRestarting ? '正在请求重启...' : '执行受控重启'}
        </button>
      ) : null}
    </div>
  )
}

function InstanceSelectorBar(props: {
  readonly detail: PluginsGetDetailOutput
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly isReadOnly: boolean
  readonly onSelectEntry: (entryId: string) => void
  readonly onOpenCreate: () => void
  readonly onOpenClone: () => void
  readonly onRequestDelete: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)]">
      <div className="flex flex-wrap items-center gap-1.5">
        {props.entries.map((entry) => {
          const isSelected = entry.id === props.activeEntry?.id
          return (
            <button
              key={entry.id}
              type="button"
              onClick={() => props.onSelectEntry(entry.id)}
              className={`inline-flex items-center gap-1.5 h-8 px-3 text-xs rounded border cursor-pointer ${
                isSelected
                  ? 'border-[var(--studio-accent)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
                  : 'border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)]'
              }`}
            >
              <span className="studio-mono">{entry.id}</span>
              <span
                className={`px-1.5 py-0.25 text-[10px] rounded border uppercase ${getStatusPillClass(entry.status)}`}
              >
                {entry.status}
              </span>
            </button>
          )
        })}

        {props.detail.manifest.reusable && !props.isReadOnly ? (
          <>
            <button
              type="button"
              onClick={props.onOpenCreate}
              className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-dashed border-[var(--studio-hairline-strong)] text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              新增实例
            </button>
            <button
              type="button"
              onClick={props.onOpenClone}
              className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-dashed border-[var(--studio-hairline-strong)] text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              克隆
            </button>
          </>
        ) : null}
      </div>

      {props.activeEntry !== null && !props.isReadOnly && !props.detail.isProtected ? (
        <button
          type="button"
          onClick={props.onRequestDelete}
          className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] hover:opacity-90 cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
          删除实例
        </button>
      ) : null}
    </div>
  )
}

function ConfigToolbar(props: {
  readonly hasCustomUi: boolean
  readonly hasProjectedSchema: boolean
  readonly effectiveViewMode: EditorViewMode
  readonly isReadOnly: boolean
  readonly isDirty: boolean
  readonly hasJsonError: boolean
  readonly isSaving: boolean
  readonly onChangeViewMode: (mode: EditorViewMode) => void
  readonly onPreviewImpact: () => void
  readonly onSave: () => void
}): JSX.Element {
  const modeButtonClass = (mode: EditorViewMode): string =>
    `inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded cursor-pointer ${
      props.effectiveViewMode === mode ? VIEW_MODE_ACTIVE_CLASS : VIEW_MODE_IDLE_CLASS
    }`

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="inline-flex items-center gap-1 p-1 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]">
        {props.hasCustomUi ? (
          <button
            type="button"
            onClick={() => props.onChangeViewMode('visual')}
            className={modeButtonClass('visual')}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            专属配置页
          </button>
        ) : null}
        {props.hasProjectedSchema ? (
          <button
            type="button"
            onClick={() => props.onChangeViewMode('schema')}
            className={modeButtonClass('schema')}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            可视化表单
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => props.onChangeViewMode('json')}
          className={modeButtonClass('json')}
        >
          <Code2 className="w-3.5 h-3.5" />
          JSON 源码
        </button>
      </div>

      {!props.isReadOnly ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!props.isDirty || props.hasJsonError || props.isSaving}
            onClick={props.onPreviewImpact}
            className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
          >
            <Eye className="w-3.5 h-3.5" />
            预览影响
          </button>
          <button
            type="button"
            disabled={!props.isDirty || props.hasJsonError || props.isSaving}
            onClick={props.onSave}
            className="inline-flex items-center gap-1.5 h-8 px-3.5 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {props.isSaving ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Save className="w-3.5 h-3.5" />
            )}
            保存并应用
          </button>
        </div>
      ) : null}
    </div>
  )
}

function usePluginWorkbenchMutations(params: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly pluginOrEntryId: string
  readonly detail: PluginsGetDetailOutput | undefined
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly draftConfig: Record<string, unknown>
  readonly notify: SchemaFormNotifyFn
  readonly invalidatePluginQueries: () => void
  readonly onSelectEntryId: (entryId: string | null) => void
  readonly onNavigateBack?: () => void
  readonly onSetPreview: (
    next: { readonly result: ControlPlaneConfigPatchResult; readonly isApplied: boolean } | null,
  ) => void
  readonly onSetConflict: (isConflicting: boolean) => void
  readonly onCloseDialogs: () => void
}) {
  const updateMutation = useMutation({
    mutationFn: async (options: { readonly dryRun: boolean }) => {
      if (!params.detail || !params.activeEntry) throw new Error('尚未选择可编辑的插件实例')
      return params.rpcClient.call('plugins/updateEntry', {
        expectedRev: params.detail.rev,
        entryId: params.activeEntry.id,
        dryRun: options.dryRun,
        summary: `Update plugin "${params.activeEntry.id}" config via Studio`,
        patch: { config: params.draftConfig },
      })
    },
    onSuccess: (result, variables) => {
      params.onSetConflict(false)
      params.onSetPreview({ result, isApplied: !variables.dryRun })
      if (!variables.dryRun) {
        params.notify(
          `已保存「${params.detail?.manifest.displayName ?? params.activeEntry?.id}」配置（${result.level}）`,
          'success',
        )
        params.invalidatePluginQueries()
      }
    },
    onError: (error: unknown) => {
      if (isConfigConflictError(error)) {
        params.onSetConflict(true)
        params.notify('配置版本已变化（409 乐观锁冲突），请刷新最新配置后重试。', 'warn')
        return
      }
      params.notify(error instanceof Error ? error.message : '保存配置失败', 'error')
    },
  })

  const createEntryMutation = useMutation({
    mutationFn: async (entryId: string) => {
      if (!params.detail) throw new Error('插件详情未加载')
      return params.rpcClient.call('plugins/createEntry', {
        expectedRev: params.detail.rev,
        summary: `Add plugin entry "${entryId}" (${params.detail.packageName})`,
        entry: { id: entryId, plugin: params.detail.packageName, enabled: true, config: {} },
      })
    },
    onSuccess: (_result, entryId) => {
      params.onCloseDialogs()
      params.onSelectEntryId(entryId)
      params.notify(`已创建并启用实例 "${entryId}"`, 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      params.notify(error instanceof Error ? error.message : '创建实例失败', 'error')
    },
  })

  const cloneEntryMutation = useMutation({
    mutationFn: async (newEntryId: string) => {
      if (!params.detail || !params.activeEntry) throw new Error('未选择源实例')
      return params.rpcClient.call('plugins/cloneEntry', {
        expectedRev: params.detail.rev,
        sourceEntryId: params.activeEntry.id,
        newEntryId,
        enabled: true,
      })
    },
    onSuccess: (_result, newEntryId) => {
      params.onCloseDialogs()
      params.onSelectEntryId(newEntryId)
      params.notify(`已克隆新实例 "${newEntryId}"`, 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      params.notify(error instanceof Error ? error.message : '克隆实例失败', 'error')
    },
  })

  const toggleMutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (!params.activeEntry) throw new Error('未选择实例')
      return params.rpcClient.call('plugins/toggle', { id: params.activeEntry.id, enabled })
    },
    onSuccess: (_result, enabled) => {
      params.notify(enabled ? '已启用该插件实例' : '已停用该插件实例', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      params.notify(error instanceof Error ? error.message : '切换状态失败', 'error')
    },
  })

  const reloadMutation = useMutation({
    mutationFn: async () => {
      if (!params.activeEntry) throw new Error('未选择实例')
      return params.rpcClient.call('plugins/reload', { id: params.activeEntry.id })
    },
    onSuccess: () => {
      params.notify('插件实例已热重载', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      params.notify(error instanceof Error ? error.message : '重载失败', 'error')
    },
  })

  const deleteEntryMutation = useMutation({
    mutationFn: async () => {
      if (!params.detail || !params.activeEntry) throw new Error('未选择实例')
      return params.rpcClient.call('plugins/deleteEntry', {
        expectedRev: params.detail.rev,
        entryId: params.activeEntry.id,
      })
    },
    onSuccess: () => {
      params.onCloseDialogs()
      params.onSelectEntryId(null)
      params.notify('已移除插件配置实例', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      params.onCloseDialogs()
      params.notify(error instanceof Error ? error.message : '删除实例失败', 'error')
    },
  })

  const uninstallMutation = useMutation({
    mutationFn: async () => {
      if (!params.detail) throw new Error('插件详情未加载')
      return params.rpcClient.call('plugins/uninstall', {
        packageName: params.detail.packageName,
        removeEntries: true,
      })
    },
    onSuccess: () => {
      params.onCloseDialogs()
      params.invalidatePluginQueries()
      params.onNavigateBack?.()
    },
    onError: (error: unknown) => {
      params.onCloseDialogs()
      params.notify(error instanceof Error ? error.message : '卸载插件失败', 'error')
    },
  })

  const restartMutation = useMutation({
    mutationFn: () =>
      params.rpcClient.call('system/requestL2Restart', {
        reason: `Apply L2 plugin config changes for ${params.detail?.packageName ?? params.pluginOrEntryId}`,
      }),
    onSuccess: () => {
      params.notify('已提交受控重启请求，控制平面正在平滑重启...', 'info')
    },
    onError: (error: unknown) => {
      params.notify(error instanceof Error ? error.message : '请求重启失败', 'error')
    },
  })

  return {
    updateMutation,
    createEntryMutation,
    cloneEntryMutation,
    toggleMutation,
    reloadMutation,
    deleteEntryMutation,
    uninstallMutation,
    restartMutation,
  }
}

function InstanceActionForm(props: {
  readonly mode: 'create' | 'clone'
  readonly sourceEntryId?: string
  readonly draftId: string
  readonly isPending: boolean
  readonly onDraftIdChange: (value: string) => void
  readonly onSubmit: (trimmedId: string) => void
  readonly onCancel: () => void
}): JSX.Element {
  const isCloneMode = props.mode === 'clone'
  return (
    <div className="p-3 rounded-lg border border-[var(--studio-accent)] bg-[var(--studio-surface-subtle)] flex flex-wrap items-center gap-2">
      <span className="text-xs text-[var(--studio-ink-secondary)]">
        {isCloneMode ? (
          <>
            从实例 <span className="studio-mono">{props.sourceEntryId}</span> 克隆为：
          </>
        ) : (
          '创建新实例 ID：'
        )}
      </span>
      <input
        type="text"
        aria-label={isCloneMode ? '克隆新实例 ID' : '新实例 ID'}
        value={props.draftId}
        onChange={(event) => props.onDraftIdChange(event.target.value)}
        className="h-7 w-48 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)]"
      />
      <button
        type="button"
        disabled={props.draftId.trim().length === 0 || props.isPending}
        onClick={() => props.onSubmit(props.draftId.trim())}
        className="h-7 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white cursor-pointer disabled:opacity-50"
      >
        {isCloneMode ? '确认克隆' : '确认新增'}
      </button>
      <button
        type="button"
        onClick={props.onCancel}
        className="h-7 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] cursor-pointer"
      >
        取消
      </button>
    </div>
  )
}

function EntryDiagnosticAlert(props: {
  readonly diagnostic: NonNullable<ControlPlanePluginEntryView['diagnostic']>
}): JSX.Element {
  return (
    <div
      role="alert"
      className="p-3.5 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)] flex items-start gap-2.5"
    >
      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
      <div className="space-y-0.5 min-w-0">
        <div className="font-semibold">运行诊断异常（{props.diagnostic.code}）</div>
        <div className="studio-mono break-all">
          {props.diagnostic.missingServices?.length
            ? `缺少依赖服务：${props.diagnostic.missingServices.join(', ')}`
            : props.diagnostic.message}
        </div>
      </div>
    </div>
  )
}

function ConfigEditorPane(props: {
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly effectiveViewMode: EditorViewMode
  readonly hasCustomUi: boolean
  readonly isReadOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly rpcClient: ControlPlaneRpcClient
  readonly draftConfig: Record<string, unknown>
  readonly rawJsonText: string
  readonly jsonParseError: string | null
  readonly matchingConfigMcpApp?: McpAppManifestEntry
  readonly mcpApps?: readonly McpAppManifestEntry[]
  readonly onDraftConfigChange: (next: Record<string, unknown>) => void
  readonly onRawJsonChange: (text: string) => void
  readonly onChangeViewMode: (mode: EditorViewMode) => void
  readonly onNotify: SchemaFormNotifyFn
}): JSX.Element {
  if (props.effectiveViewMode === 'json') {
    return (
      <div className="space-y-2">
        <textarea
          aria-label="插件配置 JSON 源码"
          rows={JSON_TEXTAREA_ROWS}
          disabled={props.isReadOnly}
          value={props.rawJsonText}
          onChange={(event) => props.onRawJsonChange(event.target.value)}
          className="w-full p-3 text-xs studio-mono rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
        />
        {props.jsonParseError !== null ? (
          <p role="alert" className="text-xs text-[var(--studio-danger)]">
            {props.jsonParseError}
          </p>
        ) : null}
      </div>
    )
  }
  if (props.effectiveViewMode === 'visual' && props.hasCustomUi) {
    return (
      <PluginUiHost
        pluginId={props.detail.packageName}
        manifest={props.detail.manifest}
        customEntryUrl={props.detail.customConfigEntryUrl}
        entry={props.activeEntry}
        value={props.draftConfig}
        onChange={props.onDraftConfigChange}
        projectedSchema={props.detail.projectedSchema}
        rpcClient={props.rpcClient}
        readOnly={props.isReadOnly}
        theme={props.theme}
        onNotify={props.onNotify}
        registeredMcpApp={props.matchingConfigMcpApp}
        mcpApps={props.mcpApps}
        onFallbackToSchema={() => props.onChangeViewMode('schema')}
        onFallbackToJsonc={() => props.onChangeViewMode('json')}
      />
    )
  }
  if (props.detail.projectedSchema !== null) {
    return (
      <SchemaForm
        projectedSchema={props.detail.projectedSchema}
        value={props.draftConfig}
        onChange={props.onDraftConfigChange}
        rpcClient={props.rpcClient}
        entryId={props.activeEntry?.id}
        readOnly={props.isReadOnly}
        onNotify={props.onNotify}
      />
    )
  }
  return (
    <div className="p-4 rounded-lg border border-dashed border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)] text-xs text-[var(--studio-ink-muted)] space-y-2">
      <p>该插件未导出 Zod 配置 Schema，你可以切换到「JSON 源码」直接编辑原始配置字段。</p>
      <button
        type="button"
        onClick={() => props.onChangeViewMode('json')}
        className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer"
      >
        <Code2 className="w-3.5 h-3.5" />
        打开 JSON 源码
      </button>
    </div>
  )
}

function PluginConfigSection(props: {
  readonly detail: PluginsGetDetailOutput
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly notice: NoticeState | null
  readonly hasConflict: boolean
  readonly isReadOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly rpcClient: ControlPlaneRpcClient
  readonly hasCustomUi: boolean
  readonly effectiveViewMode: EditorViewMode
  readonly isDirty: boolean
  readonly draftConfig: Record<string, unknown>
  readonly rawJsonText: string
  readonly jsonParseError: string | null
  readonly instanceActionMode: 'create' | 'clone' | null
  readonly instanceDraftId: string
  readonly previewResult: {
    readonly result: ControlPlaneConfigPatchResult
    readonly isApplied: boolean
  } | null
  readonly isCreatingEntry: boolean
  readonly isCloningEntry: boolean
  readonly isSavingConfig: boolean
  readonly isRestarting: boolean
  readonly matchingConfigMcpApp?: McpAppManifestEntry
  readonly mcpApps?: readonly McpAppManifestEntry[]
  readonly onRefreshDetail: () => void
  readonly onSelectEntry: (entryId: string) => void
  readonly onOpenInstanceAction: (mode: 'create' | 'clone') => void
  readonly onInstanceDraftIdChange: (value: string) => void
  readonly onSubmitInstanceAction: (trimmedId: string) => void
  readonly onCancelInstanceAction: () => void
  readonly onCreateFirstEntry: (entryId: string) => void
  readonly onRequestDeleteEntry: () => void
  readonly onChangeViewMode: (mode: EditorViewMode) => void
  readonly onPreviewImpact: () => void
  readonly onSaveConfig: () => void
  readonly onRequestRestart: () => void
  readonly onDraftConfigChange: (next: Record<string, unknown>) => void
  readonly onRawJsonChange: (text: string) => void
  readonly onNotify: SchemaFormNotifyFn
}): JSX.Element {
  return (
    <div className="space-y-4">
      {props.notice !== null ? (
        <div
          role="status"
          className={`px-3.5 py-2 text-xs rounded-lg border flex items-center justify-between gap-2 ${getNoticeToneClass(props.notice.tone)}`}
        >
          <span>{props.notice.message}</span>
          {props.hasConflict ? (
            <button
              type="button"
              onClick={props.onRefreshDetail}
              className="px-2 py-0.5 rounded border border-current bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer"
            >
              刷新最新版本
            </button>
          ) : null}
        </div>
      ) : null}

      {props.entries.length === 0 ? (
        <UnconfiguredPluginCard
          packageName={props.detail.packageName}
          displayName={props.detail.manifest.displayName}
          isReadOnly={props.isReadOnly}
          isCreating={props.isCreatingEntry}
          onCreate={props.onCreateFirstEntry}
        />
      ) : (
        <>
          <InstanceSelectorBar
            detail={props.detail}
            entries={props.entries}
            activeEntry={props.activeEntry}
            isReadOnly={props.isReadOnly}
            onSelectEntry={props.onSelectEntry}
            onOpenCreate={() => props.onOpenInstanceAction('create')}
            onOpenClone={() => props.onOpenInstanceAction('clone')}
            onRequestDelete={props.onRequestDeleteEntry}
          />

          {props.instanceActionMode !== null ? (
            <InstanceActionForm
              mode={props.instanceActionMode}
              sourceEntryId={props.activeEntry?.id}
              draftId={props.instanceDraftId}
              isPending={props.isCreatingEntry || props.isCloningEntry}
              onDraftIdChange={props.onInstanceDraftIdChange}
              onSubmit={props.onSubmitInstanceAction}
              onCancel={props.onCancelInstanceAction}
            />
          ) : null}

          {props.activeEntry?.diagnostic ? (
            <EntryDiagnosticAlert diagnostic={props.activeEntry.diagnostic} />
          ) : null}

          <ConfigToolbar
            hasCustomUi={props.hasCustomUi}
            hasProjectedSchema={props.detail.projectedSchema !== null}
            effectiveViewMode={props.effectiveViewMode}
            isReadOnly={props.isReadOnly}
            isDirty={props.isDirty}
            hasJsonError={props.jsonParseError !== null}
            isSaving={props.isSavingConfig}
            onChangeViewMode={props.onChangeViewMode}
            onPreviewImpact={props.onPreviewImpact}
            onSave={props.onSaveConfig}
          />

          {props.previewResult !== null ? (
            <PreviewImpactBanner
              preview={props.previewResult.result}
              isApplied={props.previewResult.isApplied}
              isRestarting={props.isRestarting}
              onRequestRestart={props.onRequestRestart}
            />
          ) : null}

          <ConfigEditorPane
            detail={props.detail}
            activeEntry={props.activeEntry}
            effectiveViewMode={props.effectiveViewMode}
            hasCustomUi={props.hasCustomUi}
            isReadOnly={props.isReadOnly}
            theme={props.theme}
            rpcClient={props.rpcClient}
            draftConfig={props.draftConfig}
            rawJsonText={props.rawJsonText}
            jsonParseError={props.jsonParseError}
            matchingConfigMcpApp={props.matchingConfigMcpApp}
            mcpApps={props.mcpApps}
            onDraftConfigChange={props.onDraftConfigChange}
            onRawJsonChange={props.onRawJsonChange}
            onChangeViewMode={props.onChangeViewMode}
            onNotify={props.onNotify}
          />
        </>
      )}
    </div>
  )
}

function renderStandaloneCompositeTab(params: {
  readonly tabId: string
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly onSelectTab: (tabId: string) => void
  readonly onInspect?: (title: string, payload: unknown) => void
}): JSX.Element | null {
  if (params.tabId === TAB_FILTERS) {
    return <FiltersPage rpcClient={params.rpcClient} isReadOnly={params.isReadOnly} />
  }
  if (params.tabId === TAB_PERMISSIONS) {
    return <PermissionsPage rpcClient={params.rpcClient} isReadOnly={params.isReadOnly} />
  }
  if (params.tabId === TAB_CHANNELS) {
    return (
      <ChannelsPage
        rpcClient={params.rpcClient}
        isReadOnly={params.isReadOnly}
        onInspect={params.onInspect}
      />
    )
  }
  if (params.tabId === TAB_INSPECTOR) {
    return (
      <McpInspectorPanel
        rpcClient={params.rpcClient}
        isReadOnly={params.isReadOnly}
        onSwitchToConfigTab={() => params.onSelectTab(TAB_CONFIG)}
      />
    )
  }
  if (params.tabId === TAB_MEMORY) {
    return <MemoryPage rpcClient={params.rpcClient} isReadOnly={params.isReadOnly} />
  }
  return null
}

function WorkbenchTabContent(props: {
  readonly activeTabId: string
  readonly activeTabDescriptor?: WorkbenchTabDescriptor
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly onSelectTab: (tabId: string) => void
  readonly onFilterSaved: () => void
  readonly onOpenRoute?: (route: string) => void
  readonly onInspect?: (title: string, payload: unknown) => void
  readonly renderConfigSection: () => JSX.Element
}): JSX.Element {
  const compositeView = renderStandaloneCompositeTab({
    tabId: props.activeTabId,
    rpcClient: props.rpcClient,
    isReadOnly: props.isReadOnly,
    onSelectTab: props.onSelectTab,
    onInspect: props.onInspect,
  })
  if (compositeView !== null) return compositeView
  if (props.activeTabId === TAB_SCOPE && props.activeEntry !== null) {
    return (
      <PluginScopeFilterPanel
        entry={props.activeEntry}
        expectedRev={props.detail.rev}
        rpcClient={props.rpcClient}
        isReadOnly={props.isReadOnly}
        onFilterSaved={props.onFilterSaved}
      />
    )
  }
  if (props.activeTabDescriptor?.mcpApp) {
    return (
      <SandboxAppSessionPane
        app={props.activeTabDescriptor.mcpApp}
        rpcClient={props.rpcClient}
        themeMode={props.theme}
        shouldShowMetaStrip={false}
        onOpenRoute={props.onOpenRoute}
      />
    )
  }
  return props.renderConfigSection()
}

function PluginWorkbenchErrorView(props: {
  readonly error: unknown
  readonly onNavigateBack?: () => void
}): JSX.Element {
  return (
    <div data-testid="plugin-detail-page" className="p-6 space-y-3">
      {props.onNavigateBack ? (
        <button
          type="button"
          onClick={props.onNavigateBack}
          className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          返回插件中心
        </button>
      ) : null}
      <div
        role="alert"
        className="p-4 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
      >
        加载插件详情失败：{props.error instanceof Error ? props.error.message : '未找到该插件'}
      </div>
    </div>
  )
}

/**
 * Dedicated per-plugin workbench page hosting plugin configuration, multi-instance management,
 * scope filtering, composite system views (`runtime`, `mcp`, `memory`), and plugin-owned
 * sandboxed MCP App workspace tabs.
 *
 * @param props - Target plugin identifier, active entry/tab state, manifest apps, and callbacks.
 * @returns Full-featured per-plugin workbench view.
 */
export function PluginWorkbenchPage(props: PluginWorkbenchPageProps): JSX.Element {
  const rpcClient = props.rpcClient ?? defaultRpcClient
  const isReadOnly = props.isReadOnly ?? false
  const queryClient = useQueryClient()
  const theme = useStudioStore((state) => state.theme)
  const setUnsavedDraft = useStudioStore((state) => state.setUnsavedDraft)

  const detailQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginDetail(props.pluginOrEntryId),
    queryFn: ({ signal }) =>
      rpcClient.call('plugins/getDetail', { pluginOrEntryId: props.pluginOrEntryId }, signal),
  })
  const rawDetail = detailQuery.data
  const detail =
    rawDetail !== undefined && rawDetail.manifest !== undefined && Array.isArray(rawDetail.entries)
      ? rawDetail
      : undefined
  const entries = detail?.entries ?? []

  const [localEntryId, setLocalEntryId] = useState<string | null>(null)
  const [localTabId, setLocalTabId] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<EditorViewMode>('visual')
  const [draftConfig, setDraftConfig] = useState<Record<string, unknown>>({})
  const [rawJsonText, setRawJsonText] = useState('{}')
  const [jsonParseError, setJsonParseError] = useState<string | null>(null)
  const [instanceActionMode, setInstanceActionMode] = useState<'create' | 'clone' | null>(null)
  const [instanceDraftId, setInstanceDraftId] = useState('')
  const [isConfirmDeleteOpen, setIsConfirmDeleteOpen] = useState(false)
  const [isConfirmUninstallOpen, setIsConfirmUninstallOpen] = useState(false)
  const [previewResult, setPreviewResult] = useState<{
    readonly result: ControlPlaneConfigPatchResult
    readonly isApplied: boolean
  } | null>(null)
  const [notice, setNotice] = useState<NoticeState | null>(null)
  const [hasConflict, setHasConflict] = useState(false)

  const [prevPluginOrEntryId, setPrevPluginOrEntryId] = useState(props.pluginOrEntryId)
  if (prevPluginOrEntryId !== props.pluginOrEntryId) {
    setPrevPluginOrEntryId(props.pluginOrEntryId)
    setLocalEntryId(null)
    setLocalTabId(null)
    setInstanceActionMode(null)
  }

  const activeEntry = useMemo(() => {
    if (entries.length === 0) return null
    const preferredIds = [props.activeEntryId, localEntryId, detail?.selectedEntryId]
    for (const candidate of preferredIds) {
      if (!candidate) continue
      const matched = entries.find((item) => item.id === candidate)
      if (matched !== undefined) return matched
    }
    return entries[0] ?? null
  }, [detail?.selectedEntryId, entries, localEntryId, props.activeEntryId])

  const workspaceApps = useMemo(
    () => (detail ? resolvePluginWorkspaceApps(detail, props.mcpApps, props.slots) : []),
    [detail, props.mcpApps, props.slots],
  )
  const tabModel = useMemo(
    () =>
      detail
        ? buildWorkbenchTabs(detail, activeEntry, workspaceApps)
        : { tabs: [], defaultTabId: TAB_CONFIG },
    [activeEntry, detail, workspaceApps],
  )

  const requestedTab = props.activeTab ?? localTabId ?? tabModel.defaultTabId
  const activeTabDescriptor =
    tabModel.tabs.find((tab) => tab.id === requestedTab) ??
    tabModel.tabs.find((tab) => tab.id === tabModel.defaultTabId) ??
    tabModel.tabs[0]
  const activeTabId = activeTabDescriptor?.id ?? TAB_CONFIG

  const selectEntry = useCallback(
    (entryId: string | null) => {
      setLocalEntryId(entryId)
      if (entryId !== null) props.onSelectEntry?.(entryId)
    },
    [props.onSelectEntry],
  )
  const selectTab = useCallback(
    (tabId: string) => {
      setLocalTabId(tabId)
      props.onSelectTab?.(tabId)
    },
    [props.onSelectTab],
  )

  const serverConfigSerialized = useMemo(
    () => JSON.stringify(activeEntry?.config ?? {}, null, JSON_INDENT_SPACES),
    [activeEntry?.config],
  )
  const activeEntryId = activeEntry?.id ?? null
  useEffect(() => {
    void activeEntryId
    setDraftConfig(JSON.parse(serverConfigSerialized) as Record<string, unknown>)
    setRawJsonText(serverConfigSerialized)
    setJsonParseError(null)
    setPreviewResult(null)
    setHasConflict(false)
  }, [activeEntryId, serverConfigSerialized])

  const isDirty = useMemo(() => {
    if (activeEntry === null) return false
    return JSON.stringify(draftConfig, null, JSON_INDENT_SPACES) !== serverConfigSerialized
  }, [activeEntry, draftConfig, serverConfigSerialized])

  useEffect(() => {
    setUnsavedDraft(isDirty, detail?.manifest.displayName ?? props.pluginOrEntryId)
    return () => setUnsavedDraft(false)
  }, [detail?.manifest.displayName, isDirty, props.pluginOrEntryId, setUnsavedDraft])

  const notify: SchemaFormNotifyFn = useCallback((message, tone = 'info') => {
    setNotice({ tone, message })
  }, [])
  const invalidatePluginQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
    void queryClient.invalidateQueries({
      queryKey: STUDIO_QUERY_KEYS.pluginDetail(props.pluginOrEntryId),
    })
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins })
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked })
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.manifest })
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
  }, [props.pluginOrEntryId, queryClient])

  const closeDialogs = useCallback(() => {
    setInstanceActionMode(null)
    setInstanceDraftId('')
    setIsConfirmDeleteOpen(false)
    setIsConfirmUninstallOpen(false)
  }, [])

  const mutations = usePluginWorkbenchMutations({
    rpcClient,
    pluginOrEntryId: props.pluginOrEntryId,
    detail,
    activeEntry,
    draftConfig,
    notify,
    invalidatePluginQueries,
    onSelectEntryId: selectEntry,
    onNavigateBack: props.onNavigateToPluginsHub,
    onSetPreview: setPreviewResult,
    onSetConflict: setHasConflict,
    onCloseDialogs: closeDialogs,
  })

  const handleDraftConfigChange = useCallback((next: Record<string, unknown>) => {
    setDraftConfig(next)
    setRawJsonText(JSON.stringify(next, null, JSON_INDENT_SPACES))
    setJsonParseError(null)
    setPreviewResult(null)
  }, [])

  const handleRawJsonChange = (text: string): void => {
    setRawJsonText(text)
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonParseError('插件配置根节点必须是 JSON 对象 `{ ... }`')
        return
      }
      setDraftConfig(parsed as Record<string, unknown>)
      setJsonParseError(null)
    } catch (error: unknown) {
      setJsonParseError(error instanceof Error ? error.message : 'JSON 语法错误')
    }
  }

  if (detailQuery.isPending) {
    return (
      <div
        data-testid="plugin-detail-page"
        className="p-8 flex items-center justify-center gap-2 text-xs text-[var(--studio-ink-muted)]"
      >
        <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
        正在加载插件配置元信息与 Schema...
      </div>
    )
  }

  if (detailQuery.error || !detail) {
    const fallbackCompositeView = props.activeTab
      ? renderStandaloneCompositeTab({
          tabId: props.activeTab,
          rpcClient,
          isReadOnly,
          onSelectTab: selectTab,
          onInspect: props.onInspect,
        })
      : null
    if (fallbackCompositeView !== null) {
      return (
        <div data-testid="plugin-detail-page" className="min-h-full flex flex-col">
          <div className="flex-1 w-full p-4 sm:p-6">{fallbackCompositeView}</div>
        </div>
      )
    }
    return (
      <PluginWorkbenchErrorView
        error={detailQuery.error}
        onNavigateBack={props.onNavigateToPluginsHub}
      />
    )
  }

  const hasCustomUi =
    detail.manifest.ui.mode !== 'schema' && detail.customConfigEntryUrl !== undefined
  const effectiveViewMode: EditorViewMode =
    viewMode === 'visual' && !hasCustomUi ? 'schema' : viewMode
  const matchingConfigMcpApp = props.mcpApps?.find(
    (app) =>
      isPluginIdMatchingPackage(app.pluginId, detail.packageName) ||
      app.entryUrl === detail.customConfigEntryUrl,
  )
  const isFullWidthBody = activeTabId.startsWith(APP_TAB_PREFIX) || FULL_WIDTH_TABS.has(activeTabId)
  const canShowHeaderScopePill = shouldShowScopeTab(detail, activeEntry)

  const openInstanceAction = (mode: 'create' | 'clone'): void => {
    setInstanceDraftId(
      deriveSuggestedEntryId(
        detail.packageName,
        entries.map((item) => item.id),
      ),
    )
    setInstanceActionMode((prev) => (prev === mode ? null : mode))
  }

  const handleSubmitInstanceAction = (trimmedId: string): void => {
    if (instanceActionMode === 'clone') {
      mutations.cloneEntryMutation.mutate(trimmedId)
      return
    }
    mutations.createEntryMutation.mutate(trimmedId)
  }

  return (
    <div data-testid="plugin-detail-page" className="min-h-full flex flex-col">
      <WorkbenchHeaderBar
        detail={detail}
        activeEntry={activeEntry}
        canShowScopePill={canShowHeaderScopePill}
        isReadOnly={isReadOnly}
        isToggling={mutations.toggleMutation.isPending}
        isReloading={mutations.reloadMutation.isPending}
        onNavigateBack={props.onNavigateToPluginsHub}
        onRefresh={() => void detailQuery.refetch()}
        onToggleEnabled={() => {
          if (activeEntry) mutations.toggleMutation.mutate(!activeEntry.enabled)
        }}
        onReload={() => mutations.reloadMutation.mutate()}
        onRequestUninstall={() => setIsConfirmUninstallOpen(true)}
        onOpenScopeTab={() => selectTab(TAB_SCOPE)}
      />

      <WorkbenchTabStrip tabs={tabModel.tabs} activeTabId={activeTabId} onSelectTab={selectTab} />

      <div
        className={
          isFullWidthBody ? 'flex-1 w-full p-4 sm:p-6' : 'flex-1 p-6 max-w-5xl w-full mx-auto'
        }
      >
        <WorkbenchTabContent
          activeTabId={activeTabId}
          activeTabDescriptor={activeTabDescriptor}
          detail={detail}
          activeEntry={activeEntry}
          rpcClient={rpcClient}
          isReadOnly={isReadOnly}
          theme={theme}
          onSelectTab={selectTab}
          onFilterSaved={invalidatePluginQueries}
          onOpenRoute={props.onOpenRoute}
          onInspect={props.onInspect}
          renderConfigSection={() => (
            <PluginConfigSection
              detail={detail}
              entries={entries}
              activeEntry={activeEntry}
              notice={notice}
              hasConflict={hasConflict}
              isReadOnly={isReadOnly}
              theme={theme}
              rpcClient={rpcClient}
              hasCustomUi={hasCustomUi}
              effectiveViewMode={effectiveViewMode}
              isDirty={isDirty}
              draftConfig={draftConfig}
              rawJsonText={rawJsonText}
              jsonParseError={jsonParseError}
              instanceActionMode={instanceActionMode}
              instanceDraftId={instanceDraftId}
              previewResult={previewResult}
              isCreatingEntry={mutations.createEntryMutation.isPending}
              isCloningEntry={mutations.cloneEntryMutation.isPending}
              isSavingConfig={mutations.updateMutation.isPending}
              isRestarting={mutations.restartMutation.isPending}
              matchingConfigMcpApp={matchingConfigMcpApp}
              mcpApps={props.mcpApps}
              onRefreshDetail={() => void detailQuery.refetch()}
              onSelectEntry={(entryId) => selectEntry(entryId)}
              onOpenInstanceAction={openInstanceAction}
              onInstanceDraftIdChange={setInstanceDraftId}
              onSubmitInstanceAction={handleSubmitInstanceAction}
              onCancelInstanceAction={() => setInstanceActionMode(null)}
              onCreateFirstEntry={(newId) => mutations.createEntryMutation.mutate(newId)}
              onRequestDeleteEntry={() => setIsConfirmDeleteOpen(true)}
              onChangeViewMode={setViewMode}
              onPreviewImpact={() => mutations.updateMutation.mutate({ dryRun: true })}
              onSaveConfig={() => mutations.updateMutation.mutate({ dryRun: false })}
              onRequestRestart={() => mutations.restartMutation.mutate()}
              onDraftConfigChange={handleDraftConfigChange}
              onRawJsonChange={handleRawJsonChange}
              onNotify={notify}
            />
          )}
        />
      </div>

      <ConfirmDialog
        isOpen={isConfirmDeleteOpen}
        title={`确认移除实例「${activeEntry?.id ?? ''}」？`}
        description="将从 elysia.config.json 中移除该插件实例并立即卸载对应 Fiber（本地已安装的插件包不会删除）。"
        confirmLabel="确认移除实例"
        tone="danger"
        onCancel={() => setIsConfirmDeleteOpen(false)}
        onConfirm={() => mutations.deleteEntryMutation.mutate()}
      />

      <ConfirmDialog
        isOpen={isConfirmUninstallOpen}
        title={`确认卸载插件包「${detail.packageName}」？`}
        description="将清理关联配置实例并从本地 node_modules 中卸载该插件包。"
        confirmLabel="确认卸载"
        tone="danger"
        onCancel={() => setIsConfirmUninstallOpen(false)}
        onConfirm={() => mutations.uninstallMutation.mutate()}
      />
    </div>
  )
}
