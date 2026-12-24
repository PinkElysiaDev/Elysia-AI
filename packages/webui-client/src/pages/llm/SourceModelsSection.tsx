/**
 * Matrix model discovery checklist and manual model tag entry section inside {@link LlmSourceFormModal}.
 */

import type {
  ControlPlaneDiscoveredModelItem,
  LlmDiscoverWarningItem,
  LlmMatrixDiscoverModelsInput,
} from '@elysia-ai/webui/contracts'
import { useMutation } from '@tanstack/react-query'
import { AlertTriangle, Search, X } from 'lucide-react'
import { type JSX, type KeyboardEvent, useMemo, useState } from 'react'
import { StudioButton, StudioCheckbox, StudioInput } from '../../components/ui/index.ts'
import { formatLlmProtocolLabel } from '../../lib/llm-endpoint-preview.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  callDiscoverModels,
  type DraftProtocolItem,
  extractDraftDiscoveryKeys,
  formatLlmErrorMessage,
  getModelEntryId,
  type LlmSourceFetchEndpoint,
  type LlmSourceModelEntry,
} from './llm-rpc.ts'

const DISCOVER_ERROR_FALLBACK = '请检查地址、协议与密钥配置'

/** Props accepted by {@link SourceModelsSection}. */
export interface SourceModelsSectionProps {
  readonly rpcClient: ControlPlaneRpcClient
  readonly models: readonly LlmSourceModelEntry[]
  readonly modelsError?: string
  readonly baseUrl: string
  readonly protocols: readonly DraftProtocolItem[]
  readonly fetchEndpoints: readonly LlmSourceFetchEndpoint[]
  readonly isCustomFetchEnabled: boolean
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onChangeModels: (next: LlmSourceModelEntry[]) => void
}

function toModelEntry(item: ControlPlaneDiscoveredModelItem): LlmSourceModelEntry {
  return item.protocol ? { id: item.id, protocolId: item.protocol } : item.id
}

function buildDraftDiscoveryPayload(
  props: Pick<
    SourceModelsSectionProps,
    'baseUrl' | 'protocols' | 'fetchEndpoints' | 'isCustomFetchEnabled' | 'customProtocols'
  >,
): LlmMatrixDiscoverModelsInput {
  const enabledProtocols = props.protocols
    .filter((item) => item.enabled)
    .map((item) => ({
      id: item.protocolId,
      enabled: true,
      ...(item.isUrlOverrideOpen && item.baseUrl.trim() ? { baseUrl: item.baseUrl.trim() } : {}),
    }))
  const discoveryKeys = extractDraftDiscoveryKeys(props.protocols)
  const activeFetchEndpoints = props.isCustomFetchEnabled
    ? props.fetchEndpoints
        .filter((endpoint) => endpoint.enabled !== false && endpoint.url.trim().length > 0)
        .map((endpoint) => ({
          id: endpoint.id,
          protocolId: endpoint.protocolId,
          url: endpoint.url.trim(),
          enabled: true,
          ...(endpoint.note?.trim() ? { note: endpoint.note.trim() } : {}),
        }))
    : []

  return {
    ...(props.baseUrl.trim() ? { baseUrl: props.baseUrl.trim() } : {}),
    protocols: enabledProtocols,
    ...(discoveryKeys.length > 0 ? { keys: discoveryKeys } : {}),
    ...(activeFetchEndpoints.length > 0 ? { fetchEndpoints: activeFetchEndpoints } : {}),
    ...(Object.keys(props.customProtocols).length > 0
      ? { customProtocols: props.customProtocols }
      : {}),
  }
}

function DiscoveryWarningsNotice(props: {
  readonly warnings: readonly LlmDiscoverWarningItem[]
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}): JSX.Element | null {
  if (props.warnings.length === 0) return null
  return (
    <div
      role="alert"
      className="rounded-[var(--studio-radius-sm)] border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] p-2.5 space-y-1 text-[11px] text-[var(--studio-warn)]"
    >
      <div className="flex items-center gap-1.5 font-medium">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>部分探测地址或密钥未成功</span>
      </div>
      <ul className="space-y-0.5 pl-5 list-disc">
        {props.warnings.map((warning, index) => {
          const protocolBadge = warning.protocolId
            ? `${formatLlmProtocolLabel(warning.protocolId, props.customProtocols)} · `
            : ''
          const statusSuffix =
            warning.status !== undefined ? ` (HTTP ${String(warning.status)})` : ''
          return (
            <li key={`${warning.endpointUrl}-${String(index)}`} className="break-all">
              {protocolBadge}
              <span className="studio-mono">{warning.endpointUrl}</span>
              {statusSuffix}：{warning.error}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function DiscoveredModelsChecklist(props: {
  readonly items: readonly ControlPlaneDiscoveredModelItem[]
  readonly filteredItems: readonly ControlPlaneDiscoveredModelItem[]
  readonly selectedIds: ReadonlySet<string>
  readonly selectedCount: number
  readonly filterKeyword: string
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onFilterChange: (value: string) => void
  readonly onSelectAll: () => void
  readonly onClearSelection: () => void
  readonly onToggleModel: (item: ControlPlaneDiscoveredModelItem) => void
}): JSX.Element {
  return (
    <div className="space-y-2 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] p-3 bg-[var(--studio-surface-subtle)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StudioInput
          size="xs"
          type="search"
          aria-label="筛选获取到的模型"
          value={props.filterKeyword}
          onChange={(event) => props.onFilterChange(event.target.value)}
          placeholder="筛选模型..."
          className="w-48"
        />
        <div className="flex items-center gap-2 text-[11px] text-[var(--studio-ink-muted)]">
          <span className="tabular-nums">
            已选 {props.selectedCount} / {props.items.length}
          </span>
          <StudioButton
            variant="ghost"
            size="xs"
            disabled={props.isReadOnly}
            onClick={props.onSelectAll}
          >
            全选
          </StudioButton>
          <StudioButton
            variant="ghost"
            size="xs"
            disabled={props.isReadOnly}
            onClick={props.onClearSelection}
          >
            清空
          </StudioButton>
        </div>
      </div>

      <div className="max-h-44 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1 pr-1">
        {props.filteredItems.map((item) => (
          <StudioCheckbox
            key={item.id}
            disabled={props.isReadOnly}
            isChecked={props.selectedIds.has(item.id)}
            onCheckedChange={() => props.onToggleModel(item)}
            className="px-2 py-1 rounded-[var(--studio-radius-xs)] hover:bg-[var(--studio-surface-hover)]"
            label={
              <span className="flex items-center gap-1.5 min-w-0">
                <span className="studio-mono text-xs font-normal truncate">{item.id}</span>
                {item.protocol !== undefined && (
                  <span className="shrink-0 inline-flex items-center h-4 px-1.5 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-raised)] text-[10px] font-normal text-[var(--studio-ink-muted)]">
                    {formatLlmProtocolLabel(item.protocol, props.customProtocols)}
                  </span>
                )}
              </span>
            }
          />
        ))}
      </div>
    </div>
  )
}

function SelectedModelChips(props: {
  readonly models: readonly LlmSourceModelEntry[]
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onRemove: (modelId: string) => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap gap-1.5">
      {props.models.map((entry) => {
        const id = getModelEntryId(entry)
        const protocolId = typeof entry === 'string' ? undefined : entry.protocolId
        return (
          <span
            key={id}
            className="inline-flex items-center gap-1.5 h-6 pl-2 pr-1 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] studio-mono text-[11px] text-[var(--studio-ink-primary)]"
          >
            <span>{id}</span>
            {protocolId !== undefined && (
              <span className="font-sans text-[10px] text-[var(--studio-ink-muted)]">
                {formatLlmProtocolLabel(protocolId, props.customProtocols)}
              </span>
            )}
            {!props.isReadOnly && (
              <button
                type="button"
                aria-label={`移除模型 ${id}`}
                onClick={() => props.onRemove(id)}
                className="inline-flex h-4 w-4 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-faint)] hover:text-[var(--studio-danger)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </span>
        )
      })}
    </div>
  )
}

/**
 * Interactive model selector supporting multi-protocol matrix `llm/discoverModels`
 * with native protocol tags, partial warnings banner, and manual model ID entry.
 */
export function SourceModelsSection(props: SourceModelsSectionProps): JSX.Element {
  const [discoveredItems, setDiscoveredItems] = useState<
    readonly ControlPlaneDiscoveredModelItem[]
  >([])
  const [discoveryWarnings, setDiscoveryWarnings] = useState<readonly LlmDiscoverWarningItem[]>([])
  const [filterKeyword, setFilterKeyword] = useState('')
  const [manualInput, setManualInput] = useState('')

  const selectedIds = useMemo(() => new Set(props.models.map(getModelEntryId)), [props.models])

  const discoverMutation = useMutation({
    mutationFn: () => callDiscoverModels(props.rpcClient, buildDraftDiscoveryPayload(props)),
    onSuccess: (result) => {
      const items: ControlPlaneDiscoveredModelItem[] = result.models.map((model) => ({
        id: model.id,
        displayName: model.name ?? model.id,
        ...(model.protocol !== undefined ? { protocol: model.protocol } : {}),
      }))
      setDiscoveredItems(items)
      setDiscoveryWarnings(result.warnings ?? [])
      if (props.models.length === 0 && items.length > 0) {
        props.onChangeModels(items.map(toModelEntry))
      }
    },
    onError: () => {
      setDiscoveryWarnings([])
    },
  })

  const filteredDiscovered = useMemo(() => {
    const keyword = filterKeyword.trim().toLowerCase()
    if (keyword.length === 0) return discoveredItems
    return discoveredItems.filter(
      (item) =>
        item.id.toLowerCase().includes(keyword) || item.displayName.toLowerCase().includes(keyword),
    )
  }, [discoveredItems, filterKeyword])

  const selectedDiscoveredCount = useMemo(
    () => discoveredItems.filter((item) => selectedIds.has(item.id)).length,
    [discoveredItems, selectedIds],
  )

  const toggleDiscoveredModel = (item: ControlPlaneDiscoveredModelItem): void => {
    if (selectedIds.has(item.id)) {
      props.onChangeModels(props.models.filter((entry) => getModelEntryId(entry) !== item.id))
      return
    }
    props.onChangeModels([...props.models, toModelEntry(item)])
  }

  const selectAllDiscovered = (): void => {
    const next = [...props.models]
    for (const item of filteredDiscovered) {
      if (!selectedIds.has(item.id)) {
        next.push(toModelEntry(item))
      }
    }
    props.onChangeModels(next)
  }

  const clearDiscoveredSelection = (): void => {
    const filteredIds = new Set(filteredDiscovered.map((item) => item.id))
    props.onChangeModels(props.models.filter((entry) => !filteredIds.has(getModelEntryId(entry))))
  }

  const addManualModel = (): void => {
    const trimmed = manualInput.trim()
    if (trimmed.length === 0) return
    if (!selectedIds.has(trimmed)) {
      props.onChangeModels([...props.models, trimmed])
    }
    setManualInput('')
  }

  const handleManualKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    addManualModel()
  }

  const removeModelChip = (modelId: string): void => {
    props.onChangeModels(props.models.filter((entry) => getModelEntryId(entry) !== modelId))
  }

  const hasEnabledProtocol = props.protocols.some((item) => item.enabled)
  const hasDiscoverableUrl =
    props.baseUrl.trim().length > 0 ||
    props.protocols.some((item) => item.enabled && item.isUrlOverrideOpen && item.baseUrl.trim()) ||
    (props.isCustomFetchEnabled &&
      props.fetchEndpoints.some((item) => item.enabled !== false && item.url.trim()))
  const canDiscover =
    !props.isReadOnly && hasEnabledProtocol && hasDiscoverableUrl && !discoverMutation.isPending

  return (
    <section className="space-y-3 pt-4 studio-hairline-t">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="studio-overline">模型</h3>
        <StudioButton
          variant="secondary"
          size="xs"
          icon={Search}
          isLoading={discoverMutation.isPending}
          disabled={!canDiscover}
          onClick={() => discoverMutation.mutate()}
        >
          获取模型列表
        </StudioButton>
      </div>

      {discoverMutation.isError && (
        <p role="alert" className="text-xs text-[var(--studio-warn)]">
          获取失败：{formatLlmErrorMessage(discoverMutation.error, DISCOVER_ERROR_FALLBACK)}
        </p>
      )}

      {discoveryWarnings.length > 0 && (
        <DiscoveryWarningsNotice
          warnings={discoveryWarnings}
          customProtocols={props.customProtocols}
        />
      )}

      {discoveredItems.length > 0 && (
        <DiscoveredModelsChecklist
          items={discoveredItems}
          filteredItems={filteredDiscovered}
          selectedIds={selectedIds}
          selectedCount={selectedDiscoveredCount}
          filterKeyword={filterKeyword}
          customProtocols={props.customProtocols}
          isReadOnly={props.isReadOnly}
          onFilterChange={setFilterKeyword}
          onSelectAll={selectAllDiscovered}
          onClearSelection={clearDiscoveredSelection}
          onToggleModel={toggleDiscoveredModel}
        />
      )}

      <div className="flex items-center gap-2">
        <StudioInput
          size="sm"
          isMono
          aria-label="手动添加模型"
          disabled={props.isReadOnly}
          value={manualInput}
          onChange={(event) => setManualInput(event.target.value)}
          onKeyDown={handleManualKeyDown}
          placeholder="输入模型 ID 后回车"
          className="flex-1 min-w-0"
        />
        <StudioButton
          variant="secondary"
          size="sm"
          disabled={props.isReadOnly || manualInput.trim().length === 0}
          onClick={addManualModel}
        >
          添加
        </StudioButton>
      </div>

      {props.models.length > 0 && (
        <SelectedModelChips
          models={props.models}
          customProtocols={props.customProtocols}
          isReadOnly={props.isReadOnly}
          onRemove={removeModelChip}
        />
      )}

      {props.modelsError !== undefined && (
        <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
          {props.modelsError}
        </p>
      )}
    </section>
  )
}
