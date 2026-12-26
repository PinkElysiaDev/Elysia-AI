/**
 * Default workbench tab (`models`) for `@elysia-ai/plugin-llm`: live model inventory,
 * protocol/source filters, capability icons, and one-click default-model selection.
 */

import type { ControlPlaneLlmModelItem } from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Brain, Check, Copy, Eye, Plus, Search, Wrench } from 'lucide-react'
import { type ComponentType, type JSX, useMemo, useState } from 'react'
import {
  LunarDiamondDot,
  StudioButton,
  StudioInput,
  StudioSectionCard,
  StudioSegmentedControl,
  type StudioSegmentOption,
  StudioSelect,
  StudioTable,
  StudioTableBody,
  StudioTableCell,
  StudioTableHead,
  StudioTableHeaderCell,
  StudioTableRow,
  useStudioToast,
} from '../../components/ui/index.ts'
import { formatLlmProtocolLabel, normalizeLlmProtocolId } from '../../lib/llm-endpoint-preview.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  invalidateModelAndAgentConfigQueries,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import { formatLlmErrorMessage, type LlmGatewayConfig } from './llm-rpc.ts'
import { LlmEmptyState } from './llm-shared.tsx'
import { useLlmGatewayConfig } from './use-llm-gateway.ts'

const FILTER_ALL = 'all'
const ALL_FILTER_OPTION_COUNT = 1
const MIN_PROTOCOL_FILTER_OPTIONS = 2
const COPY_FEEDBACK_DURATION_MS = 1_500
const PROTOCOL_FILTER_LAYOUT_GROUP = 'llm-models-protocol-filter'
const SET_DEFAULT_ERROR_FALLBACK = '设置默认模型失败'
const ALL_PROTOCOL_FILTER_LABEL = '全部'
const ALL_SOURCES_OPTION_LABEL = '全部渠道'
const SEARCH_MODELS_LABEL = '搜索模型或渠道'
const PROTOCOL_FILTER_ARIA_LABEL = '按协议筛选'
const SOURCE_FILTER_ARIA_LABEL = '按渠道筛选'
const SUMMARY_MODELS_LABEL = '可用模型'
const SUMMARY_SOURCES_LABEL = '模型源'
const SUMMARY_PROTOCOLS_LABEL = '协议'
const SUMMARY_DEFAULT_MODEL_LABEL = '默认模型'
const UNSET_DEFAULT_MODEL_LABEL = '未设置'
const CLEAR_FILTERS_LABEL = '清除筛选'
const MANAGE_SOURCES_LABEL = '管理模型源'
const ADD_SOURCE_LABEL = '添加模型源'
const EMPTY_FILTERED_TITLE = '没有匹配的模型'
const EMPTY_NO_MODELS_TITLE = '还没有可用模型'
const EMPTY_INACTIVE_SOURCES_DESCRIPTION = '模型源尚未启用或未添加模型'
const DEFAULT_BADGE_LABEL = '默认'
const SET_DEFAULT_ACTION_LABEL = '设为默认'
const COPY_MODEL_ID_TITLE = '复制模型标识'
const CAPABILITY_TOOLS_LABEL = '工具调用'
const CAPABILITY_VISION_LABEL = '视觉理解'
const CAPABILITY_REASONING_LABEL = '深度思考'
const COLUMN_MODEL_LABEL = '模型'
const COLUMN_SOURCE_LABEL = '渠道'
const COLUMN_PROTOCOL_LABEL = '协议'
const COLUMN_CAPABILITIES_LABEL = '能力'
const COLUMN_ACTIONS_LABEL = '操作'
const SUMMARY_METRIC_VALUE_CLASS = 'studio-display-title text-2xl tabular-nums'
const CAPABILITY_ICON_BASE_CLASS = 'inline-flex items-center justify-center'
const CAPABILITY_ICON_SUPPORTED_CLASS = 'text-[var(--studio-ink-secondary)]'
const CAPABILITY_ICON_UNSUPPORTED_CLASS = 'text-[var(--studio-ink-faint)] opacity-40'

interface LlmModelsQueryPayload {
  readonly defaultModel?: string
  readonly configuredDefaultModel?: string
}

interface ModelFilterCriteria {
  readonly searchQuery: string
  readonly selectedProtocol: string
  readonly selectedSource: string
}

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

function resolvePersistedDefaultModel(payload: LlmModelsQueryPayload | undefined): string {
  return payload?.configuredDefaultModel ?? payload?.defaultModel ?? ''
}

function buildSourceNameByIdMap(
  sources: LlmGatewayConfig['sources'],
  models: readonly ControlPlaneLlmModelItem[],
): ReadonlyMap<string, string> {
  const namesById = new Map<string, string>()
  for (const source of sources) {
    namesById.set(source.sourceId, source.displayName || source.sourceId)
  }
  for (const model of models) {
    if (model.sourceDisplayName && !namesById.has(model.providerId)) {
      namesById.set(model.providerId, model.sourceDisplayName)
    }
  }
  return namesById
}

function buildProtocolFilterOptions(
  models: readonly ControlPlaneLlmModelItem[],
  customProtocols: LlmGatewayConfig['customProtocols'],
): readonly StudioSegmentOption<string>[] {
  const seenProtocolIds = new Set<string>()
  for (const model of models) {
    const normalizedProtocolId = resolveModelProtocolId(model)
    if (normalizedProtocolId) seenProtocolIds.add(normalizedProtocolId)
  }
  const options: StudioSegmentOption<string>[] = [
    { value: FILTER_ALL, label: ALL_PROTOCOL_FILTER_LABEL },
  ]
  for (const protocolId of seenProtocolIds) {
    options.push({
      value: protocolId,
      label: formatLlmProtocolLabel(protocolId, customProtocols),
    })
  }
  return options
}

function filterModelsByCriteria(
  models: readonly ControlPlaneLlmModelItem[],
  criteria: ModelFilterCriteria,
  sourceNameById: ReadonlyMap<string, string>,
): readonly ControlPlaneLlmModelItem[] {
  const trimmedKeyword = criteria.searchQuery.trim().toLowerCase()
  return models.filter((model) => {
    if (
      (criteria.selectedProtocol !== FILTER_ALL &&
        resolveModelProtocolId(model) !== criteria.selectedProtocol) ||
      (criteria.selectedSource !== FILTER_ALL && model.providerId !== criteria.selectedSource)
    ) {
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
}

function CapabilityIcon(props: {
  readonly isSupported: boolean
  readonly icon: ComponentType<{ className?: string }>
  readonly label: string
}): JSX.Element {
  const Icon = props.icon
  const accessibleLabel = props.isSupported ? props.label : `未标记${props.label}`
  const toneClass = props.isSupported
    ? CAPABILITY_ICON_SUPPORTED_CLASS
    : CAPABILITY_ICON_UNSUPPORTED_CLASS
  return (
    <span
      role="img"
      title={accessibleLabel}
      aria-label={accessibleLabel}
      className={`${CAPABILITY_ICON_BASE_CLASS} ${toneClass}`}
    >
      <Icon className="w-3.5 h-3.5" />
    </span>
  )
}

function SummaryMetricTile(props: {
  readonly label: string
  readonly children: JSX.Element
}): JSX.Element {
  return (
    <StudioSectionCard bodyClassName="px-5 py-4 min-w-0">
      <div className="studio-overline">{props.label}</div>
      <div className="mt-1.5 min-w-0">{props.children}</div>
    </StudioSectionCard>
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
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
      <SummaryMetricTile label={SUMMARY_MODELS_LABEL}>
        <div className={SUMMARY_METRIC_VALUE_CLASS}>{props.modelCount}</div>
      </SummaryMetricTile>
      <SummaryMetricTile label={SUMMARY_SOURCES_LABEL}>
        <div className={SUMMARY_METRIC_VALUE_CLASS}>
          {props.totalSourceCount > 0
            ? `${props.enabledSourceCount}/${props.totalSourceCount}`
            : '0'}
        </div>
      </SummaryMetricTile>
      <SummaryMetricTile label={SUMMARY_PROTOCOLS_LABEL}>
        <div className={SUMMARY_METRIC_VALUE_CLASS}>{props.protocolCount}</div>
      </SummaryMetricTile>
      <SummaryMetricTile label={SUMMARY_DEFAULT_MODEL_LABEL}>
        <div className="flex items-center gap-2 min-w-0 min-h-8">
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
              {UNSET_DEFAULT_MODEL_LABEL}
            </span>
          )}
        </div>
      </SummaryMetricTile>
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
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2.5 min-w-0">
      <StudioInput
        size="sm"
        type="search"
        icon={Search}
        aria-label={SEARCH_MODELS_LABEL}
        value={props.searchQuery}
        onChange={(event) => props.onSearchChange(event.target.value)}
        placeholder={SEARCH_MODELS_LABEL}
        wrapperClassName="w-56 max-w-full"
      />
      {props.protocolOptions.length > MIN_PROTOCOL_FILTER_OPTIONS && (
        <StudioSegmentedControl
          options={props.protocolOptions}
          value={props.selectedProtocol}
          onChange={props.onProtocolChange}
          layoutGroupId={PROTOCOL_FILTER_LAYOUT_GROUP}
          ariaLabel={PROTOCOL_FILTER_ARIA_LABEL}
          size="sm"
          testId="llm-models-protocol-filter"
        />
      )}
      {props.sourceOptions.length > 0 && (
        <StudioSelect
          aria-label={SOURCE_FILTER_ARIA_LABEL}
          size="sm"
          value={props.selectedSource}
          onChange={(event) => props.onSourceChange(event.target.value)}
          wrapperClassName="w-40"
        >
          <option value={FILTER_ALL}>{ALL_SOURCES_OPTION_LABEL}</option>
          {props.sourceOptions.map((source) => (
            <option key={source.id} value={source.id}>
              {source.label}
            </option>
          ))}
        </StudioSelect>
      )}
    </div>
  )
}

function renderEmptyStateAction(props: {
  readonly isFilteredEmpty: boolean
  readonly hasSources: boolean
  readonly isReadOnly: boolean
  readonly onClearFilters: () => void
  readonly onNavigateSources: () => void
  readonly onRequestAddSource: () => void
}): JSX.Element {
  if (props.isFilteredEmpty) {
    return (
      <StudioButton variant="ghost" size="sm" onClick={props.onClearFilters}>
        {CLEAR_FILTERS_LABEL}
      </StudioButton>
    )
  }
  if (props.hasSources) {
    return (
      <StudioButton variant="primary" size="md" onClick={props.onNavigateSources}>
        {MANAGE_SOURCES_LABEL}
      </StudioButton>
    )
  }
  return (
    <StudioButton
      variant="primary"
      size="md"
      icon={Plus}
      disabled={props.isReadOnly}
      onClick={props.onRequestAddSource}
    >
      {ADD_SOURCE_LABEL}
    </StudioButton>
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
  const description =
    !props.isFilteredEmpty && props.hasSources ? EMPTY_INACTIVE_SOURCES_DESCRIPTION : undefined
  return (
    <LlmEmptyState
      title={props.isFilteredEmpty ? EMPTY_FILTERED_TITLE : EMPTY_NO_MODELS_TITLE}
      description={description}
      action={renderEmptyStateAction(props)}
    />
  )
}

function ModelRow(props: {
  readonly model: ControlPlaneLlmModelItem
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

  return (
    <StudioTableRow className="group hover:bg-[var(--studio-surface-hover)]">
      <StudioTableCell align="left">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-[var(--studio-ink-primary)] truncate">
              {model.displayName || model.modelName}
            </span>
            {props.isDefault && (
              <span className="inline-flex items-center h-4 px-1.5 rounded-[var(--studio-radius-xs)] border border-[var(--studio-pulse-border)] bg-[var(--studio-pulse-soft)] text-[10px] font-medium text-[var(--studio-pulse)]">
                {DEFAULT_BADGE_LABEL}
              </span>
            )}
          </div>
          <div className="studio-mono text-[11px] text-[var(--studio-ink-faint)] truncate">
            {model.id}
          </div>
        </div>
      </StudioTableCell>
      <StudioTableCell
        align="center"
        className="text-xs text-[var(--studio-ink-secondary)] whitespace-nowrap"
      >
        {sourceName}
      </StudioTableCell>
      <StudioTableCell align="center" className="whitespace-nowrap">
        <span className="inline-flex items-center justify-center h-5 px-2 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[11px] text-[var(--studio-ink-secondary)]">
          {protocolLabel}
        </span>
      </StudioTableCell>
      <StudioTableCell align="center" className="whitespace-nowrap">
        <div className="inline-flex items-center justify-center gap-2">
          <CapabilityIcon
            isSupported={Boolean(model.supportsTools)}
            icon={Wrench}
            label={CAPABILITY_TOOLS_LABEL}
          />
          <CapabilityIcon
            isSupported={Boolean(model.supportsVision)}
            icon={Eye}
            label={CAPABILITY_VISION_LABEL}
          />
          <CapabilityIcon
            isSupported={Boolean(model.supportsReasoning)}
            icon={Brain}
            label={CAPABILITY_REASONING_LABEL}
          />
        </div>
      </StudioTableCell>
      <StudioTableCell align="right" className="whitespace-nowrap">
        <div className="inline-flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {!props.isDefault && !props.isReadOnly && (
            <StudioButton
              variant="ghost"
              size="xs"
              disabled={props.isSettingDefault}
              onClick={() => props.onSetDefault(model)}
            >
              {SET_DEFAULT_ACTION_LABEL}
            </StudioButton>
          )}
          <StudioButton
            variant="ghost"
            size="xs"
            isIconOnly
            icon={props.isCopied ? Check : Copy}
            aria-label={`${COPY_MODEL_ID_TITLE} ${model.id}`}
            title={COPY_MODEL_ID_TITLE}
            onClick={() => props.onCopyId(model.id)}
          />
        </div>
      </StudioTableCell>
    </StudioTableRow>
  )
}

function ModelsTable(props: {
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly gateway: LlmGatewayConfig
  readonly sourceNameById: ReadonlyMap<string, string>
  readonly defaultModel: string
  readonly copiedModelId: string | null
  readonly isReadOnly: boolean
  readonly isSettingDefault: boolean
  readonly onSetDefault: (model: ControlPlaneLlmModelItem) => void
  readonly onCopyId: (modelId: string) => void
}): JSX.Element {
  return (
    <StudioSectionCard>
      <StudioTable>
        <StudioTableHead>
          <StudioTableRow>
            <StudioTableHeaderCell align="left">{COLUMN_MODEL_LABEL}</StudioTableHeaderCell>
            <StudioTableHeaderCell align="center">{COLUMN_SOURCE_LABEL}</StudioTableHeaderCell>
            <StudioTableHeaderCell align="center">{COLUMN_PROTOCOL_LABEL}</StudioTableHeaderCell>
            <StudioTableHeaderCell align="center">
              {COLUMN_CAPABILITIES_LABEL}
            </StudioTableHeaderCell>
            <StudioTableHeaderCell align="right">{COLUMN_ACTIONS_LABEL}</StudioTableHeaderCell>
          </StudioTableRow>
        </StudioTableHead>
        <StudioTableBody>
          {props.models.map((model) => (
            <ModelRow
              key={model.id}
              model={model}
              gateway={props.gateway}
              sourceNameById={props.sourceNameById}
              isDefault={props.defaultModel === model.id}
              isCopied={props.copiedModelId === model.id}
              isReadOnly={props.isReadOnly}
              isSettingDefault={props.isSettingDefault}
              onSetDefault={props.onSetDefault}
              onCopyId={props.onCopyId}
            />
          ))}
        </StudioTableBody>
      </StudioTable>
    </StudioSectionCard>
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
      void invalidateModelAndAgentConfigQueries(queryClient)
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
  const persistedDefaultModel = resolvePersistedDefaultModel(modelsQuery.data)

  const sourceNameById = useMemo(
    () => buildSourceNameByIdMap(gateway.sources, models),
    [gateway.sources, models],
  )
  const protocolOptions = useMemo(
    () => buildProtocolFilterOptions(models, gateway.customProtocols),
    [gateway.customProtocols, models],
  )
  const sourceOptions = useMemo(
    () => Array.from(sourceNameById.entries()).map(([id, label]) => ({ id, label })),
    [sourceNameById],
  )
  const filteredModels = useMemo(
    () =>
      filterModelsByCriteria(
        models,
        { searchQuery, selectedProtocol, selectedSource },
        sourceNameById,
      ),
    [models, searchQuery, selectedProtocol, selectedSource, sourceNameById],
  )

  const distinctProtocolCount = protocolOptions.length - ALL_FILTER_OPTION_COUNT
  const enabledSourceCount = gateway.sources.filter((source) => source.enabled !== false).length

  const handleCopyModelId = (modelId: string): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(modelId)
    }
    setCopiedModelId(modelId)
    pushToast({ message: `已复制 ${modelId}`, tone: 'info' })
    window.setTimeout(() => {
      setCopiedModelId((previousCopiedId) =>
        previousCopiedId === modelId ? null : previousCopiedId,
      )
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
        defaultModel={persistedDefaultModel}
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
        <ModelsTable
          models={filteredModels}
          gateway={gateway}
          sourceNameById={sourceNameById}
          defaultModel={persistedDefaultModel}
          copiedModelId={copiedModelId}
          isReadOnly={isReadOnly}
          isSettingDefault={setDefaultMutation.isPending}
          onSetDefault={(selectedModel) => setDefaultMutation.mutate(selectedModel)}
          onCopyId={handleCopyModelId}
        />
      )}
    </div>
  )
}
