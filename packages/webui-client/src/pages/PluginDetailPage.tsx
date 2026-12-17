import type {
  ControlPlaneConfigPatchResult,
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Code2,
  Copy,
  Eye,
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
import { PluginUiHost } from '../components/PluginUiHost.tsx'
import { SchemaForm, type SchemaFormNotifyFn } from '../components/schema-form/index.ts'
import { getPluginCategoryMeta } from '../lib/plugin-categories.ts'
import {
  type ControlPlaneRpcClient,
  isConfigConflictError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'

const JSON_INDENT_SPACES = 2
const NON_ID_CHARS = /[^a-zA-Z0-9._:-]+/g

/** Props accepted by {@link PluginDetailPage}. */
export interface PluginDetailPageProps {
  /** Canonical package name or entry ID to inspect and configure. */
  readonly pluginOrEntryId: string
  /** Control plane RPC client. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Whether edits are disabled (`observer` role). */
  readonly isReadOnly: boolean
  /** Registered MCP Apps from `manifest` (used when `ui.sandbox === 'iframe-mcp'`). */
  readonly mcpApps?: readonly McpAppManifestEntry[]
  /** Callback navigating back to the Plugins Hub grid. */
  readonly onBack: () => void
}

type EditorViewMode = 'visual' | 'schema' | 'json'

function deriveSuggestedEntryId(packageName: string, existingIds: readonly string[]): string {
  const base =
    packageName
      .replace(/^@elysia-ai\/plugin-/, '')
      .replace(/^@[^/]+\/elysia-ai-plugin-/, '')
      .replace(/^elysia-ai-plugin-/, '')
      .replace(NON_ID_CHARS, '-')
      .replace(/^-+|-+$/g, '') || 'plugin'
  if (!existingIds.includes(base)) return base
  let suffix = 2
  while (existingIds.includes(`${base}-${String(suffix)}`)) suffix += 1
  return `${base}-${String(suffix)}`
}

function getStatusPillClass(status: ControlPlanePluginEntryView['status']): string {
  if (status === 'active') {
    return 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
  }
  if (status === 'failed') {
    return 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
  }
  if (status === 'pending' || status === 'loading') {
    return 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
  }
  return 'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]'
}

function PluginHeaderBar(props: {
  readonly detail: PluginsGetDetailOutput
  readonly onBack: () => void
  readonly onRefresh: () => void
}): JSX.Element {
  const { detail } = props
  const categoryMeta = getPluginCategoryMeta(detail.manifest.category)
  const CategoryIcon = categoryMeta.icon
  const services = detail.manifest.services

  return (
    <div className="px-6 py-4 bg-[var(--studio-surface)] studio-hairline-b space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={props.onBack}
            className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            返回插件中心
          </button>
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
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]">
                  <ShieldCheck className="w-3 h-3" />
                  官方
                </span>
              ) : null}
              {detail.isProtected ? (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]">
                  <Lock className="w-3 h-3" />
                  核心保护
                </span>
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

        <button
          type="button"
          onClick={props.onRefresh}
          className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          刷新状态
        </button>
      </div>

      {services.provide.length > 0 || services.inject.length > 0 || services.optional.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-[11px] studio-mono">
          {services.provide.map((svc) => (
            <span
              key={`provide-${svc}`}
              className="px-2 py-0.5 rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]"
            >
              提供 ctx.{svc}
            </span>
          ))}
          {services.inject.map((svc) => (
            <span
              key={`inject-${svc}`}
              className="px-2 py-0.5 rounded border border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]"
            >
              依赖 ctx.{svc}
            </span>
          ))}
          {services.optional.map((svc) => (
            <span
              key={`opt-${svc}`}
              className="px-2 py-0.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]"
            >
              可选 ctx.{svc}
            </span>
          ))}
        </div>
      ) : null}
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

/**
 * Per-plugin visual configuration workbench supporting declarative `<SchemaForm />`,
 * author-owned `<PluginUiHost />` (`custom` / `hybrid`), JSONC fallback, multi-instance
 * management, Vault secrets, and L0/L1/L2 impact previews.
 */
export function PluginDetailPage(props: PluginDetailPageProps): JSX.Element {
  const queryClient = useQueryClient()
  const theme = useStudioStore((state) => state.theme)
  const setUnsavedDraft = useStudioStore((state) => state.setUnsavedDraft)

  const detailQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginDetail(props.pluginOrEntryId),
    queryFn: ({ signal }) =>
      props.rpcClient.call('plugins/getDetail', { pluginOrEntryId: props.pluginOrEntryId }, signal),
  })

  const detail = detailQuery.data
  const entries = detail?.entries ?? []

  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null)
  const activeEntry = useMemo(() => {
    if (entries.length === 0) return null
    if (selectedEntryId !== null) {
      const found = entries.find((item) => item.id === selectedEntryId)
      if (found !== undefined) return found
    }
    if (detail?.selectedEntryId) {
      const matched = entries.find((item) => item.id === detail.selectedEntryId)
      if (matched !== undefined) return matched
    }
    return entries[0] ?? null
  }, [detail?.selectedEntryId, entries, selectedEntryId])

  const hasCustomUi =
    detail !== undefined &&
    detail.manifest.ui.mode !== 'schema' &&
    detail.customConfigEntryUrl !== undefined

  const [viewMode, setViewMode] = useState<EditorViewMode>('visual')
  const [draftConfig, setDraftConfig] = useState<Record<string, unknown>>({})
  const [rawJsonText, setRawJsonText] = useState('{}')
  const [jsonParseError, setJsonParseError] = useState<string | null>(null)
  const [isCloningOpen, setIsCloningOpen] = useState(false)
  const [cloneEntryId, setCloneEntryId] = useState('')
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false)
  const [previewResult, setPreviewResult] = useState<{
    readonly result: ControlPlaneConfigPatchResult
    readonly isApplied: boolean
  } | null>(null)
  const [notice, setNotice] = useState<{
    readonly tone: 'info' | 'success' | 'warn' | 'error'
    readonly message: string
  } | null>(null)
  const [hasConflict, setHasConflict] = useState(false)

  const serverConfigSerialized = useMemo(
    () => JSON.stringify(activeEntry?.config ?? {}, null, JSON_INDENT_SPACES),
    [activeEntry?.config],
  )

  const activeEntrySyncKey = `${activeEntry?.id ?? ''}:${serverConfigSerialized}`

  useEffect(() => {
    const colonIdx = activeEntrySyncKey.indexOf(':')
    const serialized = colonIdx >= 0 ? activeEntrySyncKey.slice(colonIdx + 1) : '{}'
    const parsed = JSON.parse(serialized) as Record<string, unknown>
    setDraftConfig(parsed)
    setRawJsonText(serialized)
    setJsonParseError(null)
    setPreviewResult(null)
    setHasConflict(false)
  }, [activeEntrySyncKey])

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

  const updateMutation = useMutation({
    mutationFn: async (params: { readonly dryRun: boolean }) => {
      if (!detail || !activeEntry) throw new Error('尚未选择可编辑的插件实例')
      return props.rpcClient.call('plugins/updateEntry', {
        expectedRev: detail.rev,
        entryId: activeEntry.id,
        dryRun: params.dryRun,
        summary: `Update plugin "${activeEntry.id}" config via Studio`,
        patch: { config: draftConfig },
      })
    },
    onSuccess: (result, variables) => {
      setHasConflict(false)
      setPreviewResult({ result, isApplied: !variables.dryRun })
      if (!variables.dryRun) {
        notify(
          `已保存「${detail?.manifest.displayName ?? activeEntry?.id}」配置（${result.level}）`,
          'success',
        )
        invalidatePluginQueries()
      }
    },
    onError: (error: unknown) => {
      if (isConfigConflictError(error)) {
        setHasConflict(true)
        notify('配置版本已变化（409 乐观锁冲突），请刷新最新配置后重试。', 'warn')
        return
      }
      notify(error instanceof Error ? error.message : '保存配置失败', 'error')
    },
  })

  const createEntryMutation = useMutation({
    mutationFn: async (entryId: string) => {
      if (!detail) throw new Error('插件详情未加载')
      return props.rpcClient.call('plugins/createEntry', {
        expectedRev: detail.rev,
        summary: `Add plugin entry "${entryId}" (${detail.packageName})`,
        entry: {
          id: entryId,
          plugin: detail.packageName,
          enabled: true,
          config: {},
        },
      })
    },
    onSuccess: (_res, entryId) => {
      setSelectedEntryId(entryId)
      notify(`已创建并启用实例 "${entryId}"`, 'success')
      invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      notify(error instanceof Error ? error.message : '创建实例失败', 'error')
    },
  })

  const cloneEntryMutation = useMutation({
    mutationFn: async (newEntryId: string) => {
      if (!detail || !activeEntry) throw new Error('未选择源实例')
      return props.rpcClient.call('plugins/cloneEntry', {
        expectedRev: detail.rev,
        sourceEntryId: activeEntry.id,
        newEntryId,
        enabled: true,
      })
    },
    onSuccess: (_res, newEntryId) => {
      setIsCloningOpen(false)
      setCloneEntryId('')
      setSelectedEntryId(newEntryId)
      notify(`已克隆新实例 "${newEntryId}"`, 'success')
      invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      notify(error instanceof Error ? error.message : '克隆实例失败', 'error')
    },
  })

  const toggleMutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (!activeEntry) throw new Error('未选择实例')
      return props.rpcClient.call('plugins/toggle', { id: activeEntry.id, enabled })
    },
    onSuccess: (_res, enabled) => {
      notify(enabled ? '已启用该插件实例' : '已停用该插件实例', 'success')
      invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      notify(error instanceof Error ? error.message : '切换状态失败', 'error')
    },
  })

  const reloadMutation = useMutation({
    mutationFn: async () => {
      if (!activeEntry) throw new Error('未选择实例')
      return props.rpcClient.call('plugins/reload', { id: activeEntry.id })
    },
    onSuccess: () => {
      notify('插件实例已热重载', 'success')
      invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      notify(error instanceof Error ? error.message : '重载失败', 'error')
    },
  })

  const deleteEntryMutation = useMutation({
    mutationFn: async () => {
      if (!detail || !activeEntry) throw new Error('未选择实例')
      return props.rpcClient.call('plugins/deleteEntry', {
        expectedRev: detail.rev,
        entryId: activeEntry.id,
      })
    },
    onSuccess: () => {
      setConfirmDeleteOpen(false)
      setSelectedEntryId(null)
      notify('已移除插件配置实例', 'success')
      invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      setConfirmDeleteOpen(false)
      notify(error instanceof Error ? error.message : '删除实例失败', 'error')
    },
  })

  const uninstallMutation = useMutation({
    mutationFn: async () => {
      if (!detail) throw new Error('插件详情未加载')
      return props.rpcClient.call('plugins/uninstall', {
        packageName: detail.packageName,
        removeEntries: true,
      })
    },
    onSuccess: () => {
      setConfirmUninstallOpen(false)
      invalidatePluginQueries()
      props.onBack()
    },
    onError: (error: unknown) => {
      setConfirmUninstallOpen(false)
      notify(error instanceof Error ? error.message : '卸载插件失败', 'error')
    },
  })

  const restartMutation = useMutation({
    mutationFn: () =>
      props.rpcClient.call('system/requestL2Restart', {
        reason: `Apply L2 plugin config changes for ${detail?.packageName ?? props.pluginOrEntryId}`,
      }),
    onSuccess: () => {
      notify('已提交受控重启请求，控制平面正在平滑重启...', 'info')
    },
    onError: (error: unknown) => {
      notify(error instanceof Error ? error.message : '请求重启失败', 'error')
    },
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
      <div className="p-8 flex items-center justify-center gap-2 text-xs text-[var(--studio-ink-muted)]">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
        正在加载插件配置元信息与 Schema...
      </div>
    )
  }

  if (detailQuery.error || !detail) {
    return (
      <div className="p-6 space-y-3">
        <button
          type="button"
          onClick={props.onBack}
          className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          返回插件中心
        </button>
        <div
          role="alert"
          className="p-4 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
        >
          加载插件详情失败：
          {detailQuery.error instanceof Error ? detailQuery.error.message : '未找到该插件'}
        </div>
      </div>
    )
  }

  const effectiveViewMode: EditorViewMode =
    viewMode === 'visual' && !hasCustomUi ? 'schema' : viewMode
  const matchingMcpApp = props.mcpApps?.find(
    (app) => app.pluginId === detail.packageName || app.entryUrl === detail.customConfigEntryUrl,
  )

  return (
    <div data-testid="plugin-detail-page" className="min-h-full flex flex-col">
      <PluginHeaderBar
        detail={detail}
        onBack={props.onBack}
        onRefresh={() => void detailQuery.refetch()}
      />

      <div className="flex-1 p-6 max-w-5xl w-full mx-auto space-y-4">
        {notice !== null ? (
          <div
            role="status"
            className={`px-3.5 py-2 text-xs rounded-lg border flex items-center justify-between gap-2 ${
              notice.tone === 'success'
                ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
                : notice.tone === 'error'
                  ? 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
                  : notice.tone === 'warn'
                    ? 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
                    : 'border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]'
            }`}
          >
            <span>{notice.message}</span>
            {hasConflict ? (
              <button
                type="button"
                onClick={() => void detailQuery.refetch()}
                className="px-2 py-0.5 rounded border border-current bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer"
              >
                刷新最新版本
              </button>
            ) : null}
          </div>
        ) : null}

        {entries.length === 0 ? (
          <UnconfiguredPluginCard
            packageName={detail.packageName}
            displayName={detail.manifest.displayName}
            isReadOnly={props.isReadOnly}
            isCreating={createEntryMutation.isPending}
            onCreate={(newId) => createEntryMutation.mutate(newId)}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)]">
              <div className="flex flex-wrap items-center gap-1.5">
                {entries.map((entry) => {
                  const isSelected = entry.id === activeEntry?.id
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => setSelectedEntryId(entry.id)}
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

                {detail.manifest.reusable && !props.isReadOnly ? (
                  <button
                    type="button"
                    onClick={() => {
                      setCloneEntryId(
                        deriveSuggestedEntryId(
                          detail.packageName,
                          entries.map((item) => item.id),
                        ),
                      )
                      setIsCloningOpen((prev) => !prev)
                    }}
                    className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-dashed border-[var(--studio-hairline-strong)] text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    克隆新实例
                  </button>
                ) : null}
              </div>

              {activeEntry !== null ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={props.isReadOnly || detail.isProtected || toggleMutation.isPending}
                    title={
                      detail.isProtected
                        ? '核心底座插件受系统保护，禁止停用'
                        : activeEntry.enabled
                          ? '停用此实例'
                          : '启用此实例'
                    }
                    onClick={() => toggleMutation.mutate(!activeEntry.enabled)}
                    className={`inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded border cursor-pointer disabled:opacity-50 ${
                      activeEntry.enabled
                        ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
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

                  {!props.isReadOnly ? (
                    <button
                      type="button"
                      disabled={reloadMutation.isPending}
                      onClick={() => reloadMutation.mutate()}
                      className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${reloadMutation.isPending ? 'animate-spin' : ''}`}
                      />
                      重载
                    </button>
                  ) : null}

                  {!props.isReadOnly && !detail.isProtected ? (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteOpen(true)}
                      className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] hover:opacity-90 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      删除实例
                    </button>
                  ) : null}

                  {!props.isReadOnly && detail.isInstalled && !detail.isProtected ? (
                    <button
                      type="button"
                      onClick={() => setConfirmUninstallOpen(true)}
                      className="inline-flex items-center gap-1 h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] hover:border-[var(--studio-danger-border)] cursor-pointer"
                    >
                      卸载插件包
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            {isCloningOpen ? (
              <div className="p-3 rounded-lg border border-[var(--studio-accent)] bg-[var(--studio-surface-subtle)] flex flex-wrap items-center gap-2">
                <span className="text-xs text-[var(--studio-ink-secondary)]">
                  从实例 <span className="studio-mono">{activeEntry?.id}</span> 克隆为：
                </span>
                <input
                  type="text"
                  aria-label="克隆新实例 ID"
                  value={cloneEntryId}
                  onChange={(event) => setCloneEntryId(event.target.value)}
                  className="h-7 w-48 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)]"
                />
                <button
                  type="button"
                  disabled={cloneEntryMutation.isPending || cloneEntryId.trim().length === 0}
                  onClick={() => cloneEntryMutation.mutate(cloneEntryId.trim())}
                  className="h-7 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white cursor-pointer disabled:opacity-50"
                >
                  确认克隆
                </button>
                <button
                  type="button"
                  onClick={() => setIsCloningOpen(false)}
                  className="h-7 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] cursor-pointer"
                >
                  取消
                </button>
              </div>
            ) : null}

            {activeEntry?.diagnostic ? (
              <div
                role="alert"
                className="p-3.5 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)] flex items-start gap-2.5"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="space-y-0.5 min-w-0">
                  <div className="font-semibold">运行诊断异常（{activeEntry.diagnostic.code}）</div>
                  <div className="studio-mono break-all">
                    {activeEntry.diagnostic.missingServices?.length
                      ? `缺少依赖服务：${activeEntry.diagnostic.missingServices.join(', ')}`
                      : activeEntry.diagnostic.message}
                  </div>
                </div>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1 p-1 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]">
                {hasCustomUi ? (
                  <button
                    type="button"
                    onClick={() => setViewMode('visual')}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded cursor-pointer ${
                      effectiveViewMode === 'visual'
                        ? 'bg-[var(--studio-surface)] text-[var(--studio-accent-ink)] font-medium shadow-xs'
                        : 'text-[var(--studio-ink-secondary)]'
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    专属配置页
                  </button>
                ) : null}
                {detail.projectedSchema !== null ? (
                  <button
                    type="button"
                    onClick={() => setViewMode('schema')}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded cursor-pointer ${
                      effectiveViewMode === 'schema'
                        ? 'bg-[var(--studio-surface)] text-[var(--studio-accent-ink)] font-medium shadow-xs'
                        : 'text-[var(--studio-ink-secondary)]'
                    }`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    可视化表单
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setViewMode('json')}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded cursor-pointer ${
                    effectiveViewMode === 'json'
                      ? 'bg-[var(--studio-surface)] text-[var(--studio-accent-ink)] font-medium shadow-xs'
                      : 'text-[var(--studio-ink-secondary)]'
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5" />
                  JSON 源码
                </button>
              </div>

              {!props.isReadOnly ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!isDirty || jsonParseError !== null || updateMutation.isPending}
                    onClick={() => updateMutation.mutate({ dryRun: true })}
                    className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    预览影响
                  </button>
                  <button
                    type="button"
                    disabled={!isDirty || jsonParseError !== null || updateMutation.isPending}
                    onClick={() => updateMutation.mutate({ dryRun: false })}
                    className="inline-flex items-center gap-1.5 h-8 px-3.5 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
                  >
                    {updateMutation.isPending ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Save className="w-3.5 h-3.5" />
                    )}
                    保存并应用
                  </button>
                </div>
              ) : null}
            </div>

            {previewResult !== null ? (
              <PreviewImpactBanner
                preview={previewResult.result}
                isApplied={previewResult.isApplied}
                isRestarting={restartMutation.isPending}
                onRequestRestart={() => restartMutation.mutate()}
              />
            ) : null}

            {effectiveViewMode === 'json' ? (
              <div className="space-y-2">
                <textarea
                  aria-label="插件配置 JSON 源码"
                  rows={16}
                  disabled={props.isReadOnly}
                  value={rawJsonText}
                  onChange={(event) => handleRawJsonChange(event.target.value)}
                  className="w-full p-3 text-xs studio-mono rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
                />
                {jsonParseError !== null ? (
                  <p role="alert" className="text-xs text-[var(--studio-danger)]">
                    {jsonParseError}
                  </p>
                ) : null}
              </div>
            ) : effectiveViewMode === 'visual' && hasCustomUi ? (
              <PluginUiHost
                pluginId={detail.packageName}
                manifest={detail.manifest}
                customEntryUrl={detail.customConfigEntryUrl}
                entry={activeEntry}
                value={draftConfig}
                onChange={handleDraftConfigChange}
                projectedSchema={detail.projectedSchema}
                rpcClient={props.rpcClient}
                readOnly={props.isReadOnly}
                theme={theme}
                onNotify={notify}
                registeredMcpApp={matchingMcpApp}
                onFallbackToSchema={() => setViewMode('schema')}
                onFallbackToJsonc={() => setViewMode('json')}
              />
            ) : detail.projectedSchema !== null ? (
              <SchemaForm
                projectedSchema={detail.projectedSchema}
                value={draftConfig}
                onChange={handleDraftConfigChange}
                rpcClient={props.rpcClient}
                entryId={activeEntry?.id}
                readOnly={props.isReadOnly}
                onNotify={notify}
              />
            ) : (
              <div className="p-4 rounded-lg border border-dashed border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)] text-xs text-[var(--studio-ink-muted)] space-y-2">
                <p>该插件未导出 Zod 配置 Schema，你可以切换到「JSON 源码」直接编辑原始配置字段。</p>
                <button
                  type="button"
                  onClick={() => setViewMode('json')}
                  className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer"
                >
                  <Code2 className="w-3.5 h-3.5" />
                  打开 JSON 源码
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        isOpen={confirmDeleteOpen}
        title={`确认移除实例「${activeEntry?.id ?? ''}」？`}
        description="将从 elysia.config.json 中移除该插件实例并立即卸载对应 Fiber（本地已安装的插件包不会删除）。"
        confirmLabel="确认移除实例"
        tone="danger"
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => deleteEntryMutation.mutate()}
      />

      <ConfirmDialog
        isOpen={confirmUninstallOpen}
        title={`确认卸载插件包「${detail.packageName}」？`}
        description="将清理关联配置实例并从本地 node_modules 中卸载该插件包。"
        confirmLabel="确认卸载"
        tone="danger"
        onCancel={() => setConfirmUninstallOpen(false)}
        onConfirm={() => uninstallMutation.mutate()}
      />
    </div>
  )
}
