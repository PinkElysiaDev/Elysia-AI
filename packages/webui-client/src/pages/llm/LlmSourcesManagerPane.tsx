/**
 * Sources management tab (`sources`) for `@elysia-ai/plugin-llm`: hairline list of
 * configured model sources with inline enable toggle, model discovery refresh,
 * expandable model chips + override summary, and create/edit modal.
 */

import type { LlmMatrixDiscoverModelsInput } from '@elysia-ai/webui/contracts'
import { ChevronRight, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { motion } from 'motion/react'
import { type JSX, useEffect, useState } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog.tsx'
import {
  LunarDiamondDot,
  type LunarTone,
  StudioButton,
  StudioCollapse,
  StudioSwitch,
  useStudioToast,
} from '../../components/ui/index.ts'
import { formatLlmProtocolLabel } from '../../lib/llm-endpoint-preview.ts'
import { TRANSITION_FEATHER_SETTLE } from '../../lib/motion.ts'
import { type ControlPlaneRpcClient, defaultRpcClient } from '../../lib/rpc-client.ts'
import { LlmSourceFormModal } from './LlmSourceFormModal.tsx'
import {
  callDiscoverModels,
  countKeysForProtocol,
  extractSourceDiscoveryKeys,
  formatLlmErrorMessage,
  getModelEntryId,
  type LlmGatewayConfig,
  type LlmSourceConfig,
  mergeDiscoveredModelEntries,
  summarizeSourceWireOverrides,
} from './llm-rpc.ts'
import {
  computeRowStaggerDelay,
  LLM_ROW_ENTRANCE_ANIMATE,
  LLM_ROW_ENTRANCE_INITIAL,
  LlmEmptyState,
} from './llm-shared.tsx'
import { useLlmGatewayConfig } from './use-llm-gateway.ts'

const DISCOVER_ERROR_FALLBACK = '获取模型列表失败'

/** Props accepted by {@link LlmSourcesManagerPane}. */
export interface LlmSourcesManagerPaneProps {
  readonly rpcClient?: ControlPlaneRpcClient
  readonly isReadOnly?: boolean
  readonly shouldAutoOpenNewForm?: boolean
  readonly onConsumedAutoOpen?: () => void
}

function resolveSourceTone(source: LlmSourceConfig): LunarTone {
  if (source.enabled === false) return 'idle'
  return source.models.length > 0 ? 'ok' : 'warn'
}

function formatKeyCountBadge(count: number): string {
  return count === 1 ? '1 Key' : `${String(count)} Keys`
}

function formatOverrideSummary(source: LlmSourceConfig): string | null {
  const summary = summarizeSourceWireOverrides(source)
  if (summary.total === 0) return null
  const parts: string[] = []
  if (summary.headerCount > 0) parts.push(`已自定义请求头 ${String(summary.headerCount)} 项`)
  if (summary.queryCount > 0) parts.push(`查询参数 ${String(summary.queryCount)} 项`)
  if (summary.setBodyCount > 0) parts.push(`请求体覆盖 ${String(summary.setBodyCount)} 项`)
  if (summary.removeBodyCount > 0) parts.push(`删除字段 ${String(summary.removeBodyCount)} 项`)
  return parts.length > 0 ? parts.join(' · ') : '已启用扩展字段透传'
}

function buildSourceDiscoveryPayload(
  source: LlmSourceConfig,
  customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): LlmMatrixDiscoverModelsInput | null {
  const enabledProtocols = source.protocols
    .filter((item) => item.enabled !== false)
    .map((item) => ({
      id: item.protocolId,
      enabled: true,
      ...(item.baseUrl?.trim() ? { baseUrl: item.baseUrl.trim() } : {}),
    }))
  if (enabledProtocols.length === 0) return null

  const discoveryKeys = extractSourceDiscoveryKeys(source)
  const activeFetchEndpoints = (source.fetchEndpoints ?? []).filter(
    (endpoint) => endpoint.enabled !== false && endpoint.url.trim().length > 0,
  )
  return {
    ...(source.baseUrl.trim() ? { baseUrl: source.baseUrl.trim() } : {}),
    protocols: enabledProtocols,
    ...(discoveryKeys.length > 0 ? { keys: discoveryKeys } : {}),
    ...(activeFetchEndpoints.length > 0 ? { fetchEndpoints: activeFetchEndpoints } : {}),
    ...(Object.keys(customProtocols).length > 0 ? { customProtocols } : {}),
  }
}

function SourceRow(props: {
  readonly source: LlmSourceConfig
  readonly index: number
  readonly gateway: LlmGatewayConfig
  readonly isExpanded: boolean
  readonly isRefreshing: boolean
  readonly isBusy: boolean
  readonly isReadOnly: boolean
  readonly onToggleExpand: () => void
  readonly onToggleEnabled: () => void
  readonly onRefreshModels: () => void
  readonly onEdit: () => void
  readonly onDelete: () => void
}): JSX.Element {
  const { source } = props
  const isEnabled = source.enabled !== false
  const isActionDisabled = props.isReadOnly || props.isBusy
  const displayName = source.displayName || source.sourceId
  const overrideSummary = formatOverrideSummary(source)
  const staggerDelay = computeRowStaggerDelay(props.index)

  return (
    <motion.div
      initial={LLM_ROW_ENTRANCE_INITIAL}
      animate={LLM_ROW_ENTRANCE_ANIMATE}
      transition={{ ...TRANSITION_FEATHER_SETTLE, delay: staggerDelay }}
      data-testid={`llm-source-row-${source.sourceId}`}
      className="studio-hairline-b"
    >
      <div className="flex flex-wrap items-center gap-3 py-3 hover:bg-[var(--studio-surface-hover)] transition-colors px-1">
        <button
          type="button"
          aria-expanded={props.isExpanded}
          aria-label={`展开模型源 ${displayName}`}
          onClick={props.onToggleExpand}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
        >
          <ChevronRight
            className={`w-3.5 h-3.5 transition-transform ${props.isExpanded ? 'rotate-90' : ''}`}
          />
        </button>

        <LunarDiamondDot tone={resolveSourceTone(source)} />

        <div className="min-w-0 w-44 sm:w-52">
          <div className="text-xs font-semibold text-[var(--studio-ink-primary)] truncate">
            {displayName}
          </div>
          <div className="studio-mono text-[11px] text-[var(--studio-ink-faint)] truncate">
            {source.sourceId}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {source.protocols.map((protocol, protocolIndex) => {
            const keyCount = countKeysForProtocol(source, protocol.protocolId)
            const label = formatLlmProtocolLabel(protocol.protocolId, props.gateway.customProtocols)
            return (
              <span
                key={`${protocol.protocolId}-${String(protocolIndex)}`}
                className={`inline-flex items-center gap-1 h-5 px-2 rounded-[var(--studio-radius-xs)] border text-[11px] ${
                  protocol.enabled === false
                    ? 'border-[var(--studio-hairline)] text-[var(--studio-ink-faint)] opacity-60'
                    : 'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)]'
                }`}
              >
                <span>{label}</span>
                <span className="text-[10px] text-[var(--studio-ink-faint)] tabular-nums">
                  ({formatKeyCountBadge(keyCount)})
                </span>
              </span>
            )
          })}
        </div>

        <div className="flex-1 min-w-32 truncate studio-mono text-[11px] text-[var(--studio-ink-faint)]">
          {source.baseUrl}
        </div>

        <span className="text-xs tabular-nums text-[var(--studio-ink-secondary)] whitespace-nowrap">
          {source.models.length} 个模型
        </span>

        <StudioSwitch
          size="sm"
          isChecked={isEnabled}
          ariaLabel={`启用模型源 ${displayName}`}
          disabled={isActionDisabled}
          onCheckedChange={props.onToggleEnabled}
        />

        <div className="flex items-center gap-0.5">
          <StudioButton
            variant="ghost"
            size="sm"
            isIconOnly
            icon={RefreshCw}
            isLoading={props.isRefreshing}
            disabled={isActionDisabled}
            aria-label={`重新获取 ${displayName} 模型`}
            title="重新获取模型"
            onClick={props.onRefreshModels}
          />
          <StudioButton
            variant="ghost"
            size="sm"
            isIconOnly
            icon={Pencil}
            aria-label={`编辑 ${displayName}`}
            title="编辑"
            onClick={props.onEdit}
          />
          <StudioButton
            variant="danger-ghost"
            size="sm"
            isIconOnly
            icon={Trash2}
            disabled={isActionDisabled}
            aria-label={`删除 ${displayName}`}
            title="删除"
            onClick={props.onDelete}
          />
        </div>
      </div>

      <StudioCollapse isOpen={props.isExpanded}>
        <div className="pl-10 pr-4 pb-3.5 pt-1 space-y-2">
          {source.models.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {source.models.map((entry) => {
                const modelId = getModelEntryId(entry)
                return (
                  <span
                    key={modelId}
                    className="inline-flex items-center h-6 px-2 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] studio-mono text-[11px] text-[var(--studio-ink-secondary)]"
                  >
                    {modelId}
                  </span>
                )
              })}
            </div>
          ) : (
            <p className="text-xs text-[var(--studio-ink-faint)]">尚未配置模型</p>
          )}
          {overrideSummary !== null && (
            <p className="text-[11px] text-[var(--studio-ink-muted)]">{overrideSummary}</p>
          )}
        </div>
      </StudioCollapse>
    </motion.div>
  )
}

/**
 * Hairline manager view for creating, toggling, refreshing, editing, and deleting model sources.
 */
export function LlmSourcesManagerPane(props: LlmSourcesManagerPaneProps): JSX.Element {
  const rpcClient = props.rpcClient ?? defaultRpcClient
  const isReadOnly = props.isReadOnly ?? false
  const pushToast = useStudioToast()
  const { gateway, isSaving, saveGateway, saveSecret } = useLlmGatewayConfig(rpcClient)

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [refreshingSourceId, setRefreshingSourceId] = useState<string | null>(null)
  const [isFormOpen, setIsFormOpen] = useState(false)
  const [editingSource, setEditingSource] = useState<LlmSourceConfig | null>(null)
  const [deletingSource, setDeletingSource] = useState<LlmSourceConfig | null>(null)

  useEffect(() => {
    if (!props.shouldAutoOpenNewForm) return
    setEditingSource(null)
    setIsFormOpen(true)
    props.onConsumedAutoOpen?.()
  }, [props.onConsumedAutoOpen, props.shouldAutoOpenNewForm])

  const openCreateModal = (): void => {
    setEditingSource(null)
    setIsFormOpen(true)
  }

  const openEditModal = (source: LlmSourceConfig): void => {
    setEditingSource(source)
    setIsFormOpen(true)
  }

  const toggleExpand = (sourceId: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(sourceId)) next.delete(sourceId)
      else next.add(sourceId)
      return next
    })
  }

  const handleToggleEnabled = async (source: LlmSourceConfig): Promise<void> => {
    const shouldEnable = source.enabled === false
    const nextSources = gateway.sources.map((item) =>
      item.sourceId === source.sourceId ? { ...item, enabled: shouldEnable } : item,
    )
    try {
      await saveGateway(
        { ...gateway, sources: nextSources },
        { successMessage: shouldEnable ? '已启用模型源' : '已停用模型源' },
      )
    } catch {
      // Toast handled by useLlmGatewayConfig.
    }
  }

  const handleRefreshModels = async (source: LlmSourceConfig): Promise<void> => {
    const discoveryPayload = buildSourceDiscoveryPayload(source, gateway.customProtocols)
    if (discoveryPayload === null) return

    setRefreshingSourceId(source.sourceId)
    try {
      const discovered = await callDiscoverModels(rpcClient, discoveryPayload)
      const discoveredModels = discovered.models
      const warningCount = discovered.warnings?.length ?? 0

      if (!discovered.ok || (discoveredModels.length === 0 && warningCount > 0)) {
        const firstWarning = discovered.warnings?.[0]?.error ?? DISCOVER_ERROR_FALLBACK
        pushToast({ message: firstWarning, tone: 'error' })
        return
      }

      const mergedModels = mergeDiscoveredModelEntries(source.models, discoveredModels)
      const nextSources = gateway.sources.map((item) =>
        item.sourceId === source.sourceId ? { ...item, models: mergedModels } : item,
      )
      await saveGateway(
        { ...gateway, sources: nextSources },
        {
          successMessage:
            warningCount > 0
              ? `获取到 ${String(discoveredModels.length)} 个模型（${String(warningCount)} 个告警）`
              : `获取到 ${String(discoveredModels.length)} 个模型`,
        },
      )
      if (warningCount > 0 && discovered.warnings) {
        pushToast({
          message: `部分探测失败：${discovered.warnings[0]?.error ?? ''}`,
          tone: 'warn',
        })
      }
    } catch (error: unknown) {
      pushToast({
        message: formatLlmErrorMessage(error, DISCOVER_ERROR_FALLBACK),
        tone: 'error',
      })
    } finally {
      setRefreshingSourceId(null)
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deletingSource) return
    const nextSources = gateway.sources.filter((item) => item.sourceId !== deletingSource.sourceId)
    try {
      await saveGateway(
        { ...gateway, sources: nextSources },
        {
          successMessage: `已删除模型源「${deletingSource.displayName || deletingSource.sourceId}」`,
        },
      )
      setDeletingSource(null)
    } catch {
      // Toast handled by useLlmGatewayConfig.
    }
  }

  const sources = gateway.sources

  return (
    <div className="space-y-4" data-testid="llm-sources-manager-pane">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs tabular-nums text-[var(--studio-ink-muted)]">
          {sources.length} 个模型源
        </span>
        <StudioButton
          variant="primary"
          size="sm"
          icon={Plus}
          disabled={isReadOnly}
          onClick={openCreateModal}
        >
          添加模型源
        </StudioButton>
      </div>

      {sources.length === 0 ? (
        <LlmEmptyState
          title="还没有模型源"
          action={
            <StudioButton
              variant="primary"
              size="md"
              icon={Plus}
              disabled={isReadOnly}
              onClick={openCreateModal}
            >
              添加模型源
            </StudioButton>
          }
        />
      ) : (
        <div className="studio-hairline-t">
          {sources.map((source, index) => (
            <SourceRow
              key={source.sourceId}
              source={source}
              index={index}
              gateway={gateway}
              isExpanded={expandedIds.has(source.sourceId)}
              isRefreshing={refreshingSourceId === source.sourceId}
              isBusy={isSaving || refreshingSourceId !== null}
              isReadOnly={isReadOnly}
              onToggleExpand={() => toggleExpand(source.sourceId)}
              onToggleEnabled={() => void handleToggleEnabled(source)}
              onRefreshModels={() => void handleRefreshModels(source)}
              onEdit={() => openEditModal(source)}
              onDelete={() => setDeletingSource(source)}
            />
          ))}
        </div>
      )}

      <LlmSourceFormModal
        isOpen={isFormOpen}
        editingSource={editingSource}
        gateway={gateway}
        rpcClient={rpcClient}
        isReadOnly={isReadOnly}
        isSaving={isSaving}
        onClose={() => setIsFormOpen(false)}
        onSaveSecret={saveSecret}
        onSaveGateway={async (nextGateway, successMessage) => {
          await saveGateway(nextGateway, { successMessage })
        }}
      />

      <ConfirmDialog
        isOpen={deletingSource !== null}
        title={`删除模型源「${deletingSource?.displayName || deletingSource?.sourceId || ''}」？`}
        description="其下的模型将不可用。"
        confirmLabel="确认删除"
        tone="danger"
        isPending={isSaving}
        onCancel={() => setDeletingSource(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  )
}
