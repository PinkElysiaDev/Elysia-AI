/**
 * Model discovery checklist and manual model tag entry section inside {@link LlmSourceFormModal}.
 */

import type { ControlPlaneDiscoveredModelItem } from '@elysia-ai/webui/contracts'
import { useMutation } from '@tanstack/react-query'
import { Search, X } from 'lucide-react'
import { type JSX, type KeyboardEvent, useMemo, useState } from 'react'
import { StudioButton } from '../../components/ui/index.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  formatLlmErrorMessage,
  getModelEntryId,
  type LlmSourceModelEntry,
  resolveCustomProtocolKey,
} from './llm-rpc.ts'

const DISCOVER_ERROR_FALLBACK = '请检查地址与密钥'

/** Props accepted by {@link SourceModelsSection}. */
export interface SourceModelsSectionProps {
  readonly rpcClient: ControlPlaneRpcClient
  readonly models: readonly LlmSourceModelEntry[]
  readonly modelsError?: string
  readonly protocolId: string
  readonly effectiveBaseUrl: string
  readonly discoveryApiKey?: string
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onChangeModels: (next: LlmSourceModelEntry[]) => void
}

function DiscoveredModelsChecklist(props: {
  readonly items: readonly ControlPlaneDiscoveredModelItem[]
  readonly filteredItems: readonly ControlPlaneDiscoveredModelItem[]
  readonly selectedIds: ReadonlySet<string>
  readonly selectedCount: number
  readonly filterKeyword: string
  readonly isReadOnly: boolean
  readonly onFilterChange: (value: string) => void
  readonly onSelectAll: () => void
  readonly onClearSelection: () => void
  readonly onToggleModel: (modelId: string) => void
}): JSX.Element {
  return (
    <div className="space-y-2 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] p-3 bg-[var(--studio-surface-subtle)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <input
          type="search"
          aria-label="筛选获取到的模型"
          value={props.filterKeyword}
          onChange={(event) => props.onFilterChange(event.target.value)}
          placeholder="筛选模型..."
          className="studio-input w-48 h-7"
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

      <div className="max-h-40 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1 pr-1">
        {props.filteredItems.map((item) => (
          <label
            key={item.id}
            className="flex items-center gap-2 px-2 py-1 rounded-[var(--studio-radius-xs)] hover:bg-[var(--studio-surface-hover)] text-xs cursor-pointer"
          >
            <input
              type="checkbox"
              disabled={props.isReadOnly}
              checked={props.selectedIds.has(item.id)}
              onChange={() => props.onToggleModel(item.id)}
            />
            <span className="studio-mono truncate text-[var(--studio-ink-primary)]">{item.id}</span>
          </label>
        ))}
      </div>
    </div>
  )
}

function SelectedModelChips(props: {
  readonly models: readonly LlmSourceModelEntry[]
  readonly isReadOnly: boolean
  readonly onRemove: (modelId: string) => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap gap-1.5">
      {props.models.map((entry) => {
        const id = getModelEntryId(entry)
        return (
          <span
            key={id}
            className="inline-flex items-center gap-1 h-6 pl-2 pr-1 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] studio-mono text-[11px] text-[var(--studio-ink-primary)]"
          >
            {id}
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
 * Interactive model selector supporting live `llm/discoverModels` fetch with searchable
 * checklist alongside manual model ID chip entry.
 */
export function SourceModelsSection(props: SourceModelsSectionProps): JSX.Element {
  const [discoveredItems, setDiscoveredItems] = useState<
    readonly ControlPlaneDiscoveredModelItem[]
  >([])
  const [filterKeyword, setFilterKeyword] = useState('')
  const [manualInput, setManualInput] = useState('')

  const selectedIds = useMemo(() => new Set(props.models.map(getModelEntryId)), [props.models])

  const discoverMutation = useMutation({
    mutationFn: () => {
      const customKey = resolveCustomProtocolKey(props.protocolId)
      const customProtocol = props.customProtocols[customKey]
      return props.rpcClient.call('llm/discoverModels', {
        protocol: props.protocolId,
        baseUrl: props.effectiveBaseUrl.trim(),
        ...(props.discoveryApiKey !== undefined ? { apiKey: props.discoveryApiKey } : {}),
        ...(customProtocol !== undefined ? { customProtocol } : {}),
      })
    },
    onSuccess: (result) => {
      setDiscoveredItems(result.items)
      if (props.models.length === 0 && result.items.length > 0) {
        props.onChangeModels(result.items.map((item) => item.id))
      }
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

  const toggleDiscoveredModel = (modelId: string): void => {
    if (selectedIds.has(modelId)) {
      props.onChangeModels(props.models.filter((entry) => getModelEntryId(entry) !== modelId))
      return
    }
    props.onChangeModels([...props.models, modelId])
  }

  const selectAllDiscovered = (): void => {
    const next = [...props.models]
    for (const item of filteredDiscovered) {
      if (!selectedIds.has(item.id)) {
        next.push(item.id)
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

  const canDiscover =
    !props.isReadOnly && props.effectiveBaseUrl.trim().length > 0 && !discoverMutation.isPending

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

      {discoveredItems.length > 0 && (
        <DiscoveredModelsChecklist
          items={discoveredItems}
          filteredItems={filteredDiscovered}
          selectedIds={selectedIds}
          selectedCount={selectedDiscoveredCount}
          filterKeyword={filterKeyword}
          isReadOnly={props.isReadOnly}
          onFilterChange={setFilterKeyword}
          onSelectAll={selectAllDiscovered}
          onClearSelection={clearDiscoveredSelection}
          onToggleModel={toggleDiscoveredModel}
        />
      )}

      <div className="flex items-center gap-2">
        <input
          type="text"
          aria-label="手动添加模型"
          disabled={props.isReadOnly}
          value={manualInput}
          onChange={(event) => setManualInput(event.target.value)}
          onKeyDown={handleManualKeyDown}
          placeholder="输入模型 ID 后回车"
          className="studio-input studio-mono flex-1"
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
