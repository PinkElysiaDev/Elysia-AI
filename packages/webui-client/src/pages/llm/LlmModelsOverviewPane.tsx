/**
 * Default workbench tab (`models`) for `@elysia-ai/plugin-llm`: live model inventory,
 * protocol/source filters, capability icons, and one-click default-model selection.
 */

import type { ControlPlaneLlmModelItem } from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Brain, Check, Copy, Eye, Plus, Search, Wrench } from 'lucide-react'
import { motion } from 'motion/react'
import { type ComponentType, type JSX, useMemo, useState } from 'react'
import {
  LunarDiamondDot,
  StudioButton,
  StudioSegmentedControl,
  type StudioSegmentOption,
  useStudioToast,
} from '../../components/ui/index.ts'
import { formatLlmProtocolLabel, normalizeLlmProtocolId } from '../../lib/llm-endpoint-preview.ts'
import { TRANSITION_FEATHER_SETTLE } from '../../lib/motion.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import { formatLlmErrorMessage, type LlmGatewayConfig } from './llm-rpc.ts'
import { computeRowStaggerDelay, LlmEmptyState } from './llm-shared.tsx'
import { useLlmGatewayConfig } from './use-llm-gateway.ts'

const FILTER_ALL = 'all'
const MIN_PROTOCOL_FILTER_OPTIONS = 2
const COPY_FEEDBACK_DURATION_MS = 1_500
const PROTOCOL_FILTER_LAYOUT_GROUP = 'llm-models-protocol-filter'
const SET_DEFAULT_ERROR_FALLBACK = '设置默认模型失败'

/** Props accepted by {@link LlmModelsOverviewPane}. */
export interface LlmModelsOverviewPaneProps {
  readonly rpcClient?: ControlPlaneRpcClient
  readonly isReadOnly?: boolean
  readonly onNavigateSources: () => void
  readonly onRequestAddSource: () => void
}

function resolveModelProtocolId(model: ControlPlaneLlmModelItem): string {
  return model.protocolId ? normalizeLlmProtocolId(model.protocolId) : ''
}

function CapabilityIcon(props: {
  readonly isSupported: boolean
  readonly icon: ComponentType<{ className?: string }>
  readonly label: string
}): JSX.Element {
  const Icon = props.icon
  return (
    <span
      role="img"
      title={props.isSupported ? props.label : `未标记${props.label}`}
      aria-label={props.isSupported ? props.label : `未标记${props.label}`}
      className={
        props.isSupported
          ? 'inline-flex items-center justify-center text-[var(--studio-ink-secondary)]'
          : 'inline-flex items-center justify-center text-[var(--studio-ink-faint)] opacity-40'
      }
    >
      <Icon className="w-3.5 h-3.5" />
    </span>
  )
}

function SummaryStrip(props: {
  readonly modelCount: number
  readonly enabledSourceCount: number
  readonly totalSourceCount: number
  readonly protocolCount: number
  readonly defaultModel: string
}): JSX.Element {
  const hasDefaultModel = props.defaultModel.trim().length > 0
  return (
    <div className="flex flex-wrap items-stretch pb-5 studio-hairline-b gap-y-4">
      <div className="pr-6 sm:pr-8">
        <div className="studio-overline">可用模型</div>
        <div className="mt-1 studio-title text-xl tabular-nums">{props.modelCount}</div>
      </div>
      <div className="px-6 sm:px-8 studio-hairline-l">
        <div className="studio-overline">模型源</div>
        <div className="mt-1 studio-title text-xl tabular-nums">
          {props.totalSourceCount > 0
            ? `${props.enabledSourceCount}/${props.totalSourceCount}`
            : '0'}
        </div>
      </div>
      <div className="px-6 sm:px-8 studio-hairline-l">
        <div className="studio-overline">协议</div>
        <div className="mt-1 studio-title text-xl tabular-nums">{props.protocolCount}</div>
      </div>
      <div className="pl-6 sm:pl-8 studio-hairline-l min-w-0 flex-1">
        <div className="studio-overline">默认模型</div>
        <div className="mt-1.5 flex items-center gap-2 min-w-0">
          {hasDefaultModel ? (
            <span
              title={props.defaultModel}
              className="studio-mono text-sm font-medium text-[var(--studio-ink-primary)] truncate"
            >
              {props.defaultModel}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs text-[var(--studio-warn)]">
              <LunarDiamondDot tone="warn" />
              未设置
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

function ModelsToolbar(props: {
  readonly searchQuery: string
  readonly selectedProtocol: string
  readonly selectedSource: string
  readonly protocolOptions: readonly StudioSegmentOption<string>[]
  readonly sourceOptions: readonly { readonly id: string; readonly label: string }[]
  readonly onSearchChange: (value: string) => void
  readonly onProtocolChange: (value: string) => void
  readonly onSourceChange: (value: string) => void
  readonly onNavigateSources: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-0">
        <div className="relative w-56 max-w-full">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[var(--studio-ink-faint)]" />
          <input
            type="search"
            aria-label="搜索模型或渠道"
            value={props.searchQuery}
            onChange={(event) => props.onSearchChange(event.target.value)}
            placeholder="搜索模型或渠道"
            className="studio-input pl-8"
          />
        </div>
        {props.protocolOptions.length > MIN_PROTOCOL_FILTER_OPTIONS && (
          <StudioSegmentedControl
            options={props.protocolOptions}
            value={props.selectedProtocol}
            onChange={props.onProtocolChange}
            layoutGroupId={PROTOCOL_FILTER_LAYOUT_GROUP}
            ariaLabel="按协议筛选"
            size="sm"
            testId="llm-models-protocol-filter"
          />
        )}
        {props.sourceOptions.length > 0 && (
          <select
            aria-label="按渠道筛选"
            value={props.selectedSource}
            onChange={(event) => props.onSourceChange(event.target.value)}
            className="studio-input w-40 cursor-pointer"
          >
            <option value={FILTER_ALL}>全部渠道</option>
            {props.sourceOptions.map((source) => (
              <option key={source.id} value={source.id}>
                {source.label}
              </option>
            ))}
          </select>
        )}
      </div>
      <StudioButton variant="secondary" size="sm" onClick={props.onNavigateSources}>
        管理模型源
      </StudioButton>
    </div>
  )
}

function ModelsEmptyState(props: {
  readonly isFilteredEmpty: boolean
  readonly hasSources: boolean
  readonly isReadOnly: boolean
  readonly onClearFilters: () => void
  readonly onNavigateSources: () => void
  readonly onRequestAddSource: () => void
}): JSX.Element {
  const description = props.isFilteredEmpty
    ? undefined
    : props.hasSources
      ? '当前模型源尚未启用或未添加模型，前往管理页检查设置。'
      : '添加一个模型源后，这里会列出它提供的全部模型。'
  const action = props.isFilteredEmpty ? (
    <StudioButton variant="ghost" size="sm" onClick={props.onClearFilters}>
      清除筛选
    </StudioButton>
  ) : props.hasSources ? (
    <StudioButton variant="primary" size="md" onClick={props.onNavigateSources}>
      管理模型源
    </StudioButton>
  ) : (
    <StudioButton
      variant="primary"
      size="md"
      icon={Plus}
      disabled={props.isReadOnly}
      onClick={props.onRequestAddSource}
    >
      添加模型源
    </StudioButton>
  )
  return (
    <LlmEmptyState
      title={props.isFilteredEmpty ? '没有匹配的模型' : '还没有可用模型'}
      description={description}
      action={action}
    />
  )
}

function ModelRow(props: {
  readonly model: ControlPlaneLlmModelItem
  readonly index: number
  readonly gateway: LlmGatewayConfig
  readonly sourceNameById: ReadonlyMap<string, string>
  readonly isDefault: boolean
  readonly isCopied: boolean
  readonly isReadOnly: boolean
  readonly isSettingDefault: boolean
  readonly onSetDefault: (model: ControlPlaneLlmModelItem) => void
  readonly onCopyId: (modelId: string) => void
}): JSX.Element {
  const { model } = props
  const sourceName =
    model.sourceDisplayName ?? props.sourceNameById.get(model.providerId) ?? model.providerId
  const protocolLabel = formatLlmProtocolLabel(model.protocolId, props.gateway.customProtocols)
  const staggerDelay = computeRowStaggerDelay(props.index)

  return (
    <motion.tr
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ ...TRANSITION_FEATHER_SETTLE, delay: staggerDelay }}
      className="group h-11 studio-hairline-b hover:bg-[var(--studio-surface-hover)] transition-colors"
    >
      <td className="py-2 pr-4">
        <div className="flex items-center gap-2.5 min-w-0">
          {props.isDefault && <LunarDiamondDot tone="pulse" label="默认对话模型" />}
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-[var(--studio-ink-primary)] truncate">
                {model.displayName || model.modelName}
              </span>
              {props.isDefault && (
                <span className="inline-flex items-center h-4 px-1.5 rounded-[var(--studio-radius-xs)] border border-[var(--studio-pulse-border)] bg-[var(--studio-pulse-soft)] text-[10px] font-medium text-[var(--studio-pulse)]">
                  默认
                </span>
              )}
            </div>
            <div className="studio-mono text-[11px] text-[var(--studio-ink-faint)] truncate">
              {model.id}
            </div>
          </div>
        </div>
      </td>
      <td className="py-2 pr-4 text-xs text-[var(--studio-ink-secondary)] whitespace-nowrap">
        {sourceName}
      </td>
      <td className="py-2 pr-4 whitespace-nowrap">
        <span className="inline-flex items-center h-5 px-2 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[11px] text-[var(--studio-ink-secondary)]">
          {protocolLabel}
        </span>
      </td>
      <td className="py-2 pr-4 whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          <CapabilityIcon
            isSupported={Boolean(model.supportsTools)}
            icon={Wrench}
            label="工具调用"
          />
          <CapabilityIcon isSupported={Boolean(model.supportsVision)} icon={Eye} label="视觉理解" />
          <CapabilityIcon
            isSupported={Boolean(model.supportsReasoning)}
            icon={Brain}
            label="深度思考"
          />
        </div>
      </td>
      <td className="py-2 text-right whitespace-nowrap">
        <div className="inline-flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {!props.isDefault && !props.isReadOnly && (
            <StudioButton
              variant="ghost"
              size="xs"
              disabled={props.isSettingDefault}
              onClick={() => props.onSetDefault(model)}
            >
              设为默认
            </StudioButton>
          )}
          <StudioButton
            variant="ghost"
            size="xs"
            isIconOnly
            icon={props.isCopied ? Check : Copy}
            aria-label={`复制模型标识 ${model.id}`}
            title="复制模型标识"
            onClick={() => props.onCopyId(model.id)}
          />
        </div>
      </td>
    </motion.tr>
  )
}

/**
 * Models overview pane displaying every registered model, its source channel, wire
 * protocol, capability hints, and quick actions to set the active default model.
 */
export function LlmModelsOverviewPane(props: LlmModelsOverviewPaneProps): JSX.Element {
  const rpcClient = props.rpcClient ?? defaultRpcClient
  const isReadOnly = props.isReadOnly ?? false
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()
  const { gateway } = useLlmGatewayConfig(rpcClient)

  const [searchQuery, setSearchQuery] = useState('')
  const [selectedProtocol, setSelectedProtocol] = useState<string>(FILTER_ALL)
  const [selectedSource, setSelectedSource] = useState<string>(FILTER_ALL)
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null)

  const modelsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.llmModels,
    queryFn: ({ signal }) => rpcClient.call('llm/listModels', {}, signal),
  })

  const setDefaultMutation = useMutation({
    mutationFn: (model: ControlPlaneLlmModelItem) =>
      rpcClient.call('llm/setDefaultModel', { modelId: model.id }),
    onSuccess: (_result, model) => {
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentOnboardingStatus })
      pushToast({
        message: `已将 ${model.displayName || model.id} 设为默认对话模型`,
        tone: 'success',
      })
    },
    onError: (error: unknown) => {
      pushToast({
        message: formatLlmErrorMessage(error, SET_DEFAULT_ERROR_FALLBACK),
        tone: 'error',
      })
    },
  })

  const models = modelsQuery.data?.items ?? []
  const defaultModel = modelsQuery.data?.defaultModel ?? ''

  const sourceNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const source of gateway.sources) {
      map.set(source.sourceId, source.displayName || source.sourceId)
    }
    for (const model of models) {
      if (model.sourceDisplayName && !map.has(model.providerId)) {
        map.set(model.providerId, model.sourceDisplayName)
      }
    }
    return map
  }, [gateway.sources, models])

  const protocolOptions = useMemo<readonly StudioSegmentOption<string>[]>(() => {
    const seen = new Set<string>()
    for (const model of models) {
      const normalized = resolveModelProtocolId(model)
      if (normalized) seen.add(normalized)
    }
    const items: StudioSegmentOption<string>[] = [{ value: FILTER_ALL, label: '全部' }]
    for (const protocolId of seen) {
      items.push({
        value: protocolId,
        label: formatLlmProtocolLabel(protocolId, gateway.customProtocols),
      })
    }
    return items
  }, [gateway.customProtocols, models])

  const sourceOptions = useMemo(() => {
    return Array.from(sourceNameById.entries()).map(([id, label]) => ({ id, label }))
  }, [sourceNameById])

  const filteredModels = useMemo(() => {
    const trimmedKeyword = searchQuery.trim().toLowerCase()
    return models.filter((model) => {
      if (selectedProtocol !== FILTER_ALL && resolveModelProtocolId(model) !== selectedProtocol) {
        return false
      }
      if (selectedSource !== FILTER_ALL && model.providerId !== selectedSource) {
        return false
      }
      if (trimmedKeyword.length === 0) return true
      const sourceLabel = (sourceNameById.get(model.providerId) ?? model.providerId).toLowerCase()
      return (
        model.id.toLowerCase().includes(trimmedKeyword) ||
        model.displayName.toLowerCase().includes(trimmedKeyword) ||
        model.modelName.toLowerCase().includes(trimmedKeyword) ||
        sourceLabel.includes(trimmedKeyword)
      )
    })
  }, [models, searchQuery, selectedProtocol, selectedSource, sourceNameById])

  const distinctProtocolCount = Math.max(0, protocolOptions.length - 1)
  const enabledSourceCount = gateway.sources.filter((source) => source.enabled !== false).length

  const handleCopyModelId = (modelId: string): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(modelId)
    }
    setCopiedModelId(modelId)
    pushToast({ message: `已复制 ${modelId}`, tone: 'info' })
    window.setTimeout(() => {
      setCopiedModelId((prev) => (prev === modelId ? null : prev))
    }, COPY_FEEDBACK_DURATION_MS)
  }

  const clearFilters = (): void => {
    setSearchQuery('')
    setSelectedProtocol(FILTER_ALL)
    setSelectedSource(FILTER_ALL)
  }

  return (
    <div className="space-y-5" data-testid="llm-models-overview-pane">
      <SummaryStrip
        modelCount={models.length}
        enabledSourceCount={enabledSourceCount}
        totalSourceCount={gateway.sources.length}
        protocolCount={distinctProtocolCount}
        defaultModel={defaultModel}
      />

      {models.length > 0 && (
        <ModelsToolbar
          searchQuery={searchQuery}
          selectedProtocol={selectedProtocol}
          selectedSource={selectedSource}
          protocolOptions={protocolOptions}
          sourceOptions={sourceOptions}
          onSearchChange={setSearchQuery}
          onProtocolChange={setSelectedProtocol}
          onSourceChange={setSelectedSource}
          onNavigateSources={props.onNavigateSources}
        />
      )}

      {filteredModels.length === 0 ? (
        <ModelsEmptyState
          isFilteredEmpty={models.length > 0}
          hasSources={gateway.sources.length > 0}
          isReadOnly={isReadOnly}
          onClearFilters={clearFilters}
          onNavigateSources={props.onNavigateSources}
          onRequestAddSource={props.onRequestAddSource}
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="studio-hairline-b">
                <th className="py-2 pr-4 studio-overline font-semibold">模型</th>
                <th className="py-2 pr-4 studio-overline font-semibold">渠道</th>
                <th className="py-2 pr-4 studio-overline font-semibold">协议</th>
                <th className="py-2 pr-4 studio-overline font-semibold">能力</th>
                <th className="py-2 text-right studio-overline font-semibold">操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredModels.map((model, index) => (
                <ModelRow
                  key={model.id}
                  model={model}
                  index={index}
                  gateway={gateway}
                  sourceNameById={sourceNameById}
                  isDefault={defaultModel === model.id}
                  isCopied={copiedModelId === model.id}
                  isReadOnly={isReadOnly}
                  isSettingDefault={setDefaultMutation.isPending}
                  onSetDefault={(target) => setDefaultMutation.mutate(target)}
                  onCopyId={handleCopyModelId}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
