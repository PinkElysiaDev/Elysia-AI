import type { ControlPlaneUiOptionsSource } from '@elysia-ai/webui/contracts'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { type JSX, useCallback, useEffect, useId, useMemo, useState } from 'react'
import { type ControlPlaneRpcClient, invokeClientRawRpc } from '../../lib/rpc-client.ts'
import { readUiFieldValue } from '../../lib/ui-condition.ts'

const DEFAULT_ITEMS_PATH = 'items'

/** Single normalized option item extracted from an RPC `optionsSource` response. */
export interface DynamicComboboxOption {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly group?: string
}

/** Props accepted by {@link DynamicComboboxField}. */
export interface DynamicComboboxFieldProps {
  /** Current string field value. */
  readonly value: string
  /** Invoked when operator selects a dynamic option or types a custom value. */
  readonly onChange: (nextValue: string) => void
  /** Declarative RPC data source descriptor from `.meta({ optionsSource })`. */
  readonly optionsSource: ControlPlaneUiOptionsSource
  /** Current root form draft used to extract `paramsFromFields`. */
  readonly rootValues: Readonly<Record<string, unknown>>
  /** Current parent path segments for relative `paramsFromFields` lookup. */
  readonly parentPath: readonly string[]
  /** Control plane RPC client executing `optionsSource.rpc`. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Optional input placeholder. */
  readonly placeholder?: string
  /** Whether the control is disabled. */
  readonly isDisabled?: boolean
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extractItemsArray(payload: unknown, itemsPath: string | undefined): readonly unknown[] {
  if (Array.isArray(payload)) return payload
  if (!isRecord(payload)) return []
  const segments = (itemsPath ?? DEFAULT_ITEMS_PATH).split('.').filter((seg) => seg.length > 0)
  let cursor: unknown = payload
  for (const seg of segments) {
    if (!isRecord(cursor)) return []
    cursor = cursor[seg]
  }
  return Array.isArray(cursor) ? cursor : []
}

function mapOptionsFromResponse(
  payload: unknown,
  source: ControlPlaneUiOptionsSource,
): readonly DynamicComboboxOption[] {
  const rawItems = extractItemsArray(payload, source.itemsPath)
  const options: DynamicComboboxOption[] = []
  const seen = new Set<string>()
  for (const item of rawItems) {
    if (!isRecord(item)) continue
    const rawValue = item[source.valueField]
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') continue
    const strValue = String(rawValue)
    if (seen.has(strValue)) continue
    seen.add(strValue)
    const rawLabel = item[source.labelField]
    const rawDesc = source.descriptionField ? item[source.descriptionField] : undefined
    const rawGroup = source.groupField ? item[source.groupField] : undefined
    options.push({
      value: strValue,
      label: typeof rawLabel === 'string' && rawLabel.length > 0 ? rawLabel : strValue,
      ...(typeof rawDesc === 'string' && rawDesc.length > 0 ? { description: rawDesc } : {}),
      ...(typeof rawGroup === 'string' && rawGroup.length > 0 ? { group: rawGroup } : {}),
    })
  }
  return options
}

function buildRpcParams(
  source: ControlPlaneUiOptionsSource,
  rootValues: Readonly<Record<string, unknown>>,
  parentPath: readonly string[],
): Readonly<Record<string, unknown>> {
  const params: Record<string, unknown> = {}
  for (const fieldPath of source.paramsFromFields ?? []) {
    const val = readUiFieldValue(rootValues, fieldPath, parentPath)
    if (val !== undefined) {
      const leafKey = fieldPath.split(/[./]/).pop() ?? fieldPath
      params[leafKey] = val
    }
  }
  return params
}

/**
 * Live RPC-backed combobox allowing operators to pick from dynamically queried server options
 * (e.g. `llm/listModels`, `llm/discoverModels`) or enter a custom identifier directly.
 */
export function DynamicComboboxField(props: DynamicComboboxFieldProps): JSX.Element {
  const inputId = useId()
  const [options, setOptions] = useState<readonly DynamicComboboxOption[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [isOpen, setIsOpen] = useState(false)

  const rpcParamsKey = useMemo(
    () => JSON.stringify(buildRpcParams(props.optionsSource, props.rootValues, props.parentPath)),
    [props.optionsSource, props.rootValues, props.parentPath],
  )

  const loadOptions = useCallback(async () => {
    setIsLoading(true)
    setErrorMessage(null)
    try {
      const parsedParams = JSON.parse(rpcParamsKey) as Readonly<Record<string, unknown>>
      const result = await invokeClientRawRpc(
        props.rpcClient,
        props.optionsSource.rpc,
        parsedParams,
      )
      setOptions(mapOptionsFromResponse(result, props.optionsSource))
    } catch (error: unknown) {
      setErrorMessage(error instanceof Error ? error.message : '加载动态选项失败')
    } finally {
      setIsLoading(false)
    }
  }, [props.rpcClient, props.optionsSource, rpcParamsKey])

  useEffect(() => {
    void loadOptions()
  }, [loadOptions])

  const filteredOptions = useMemo(() => {
    const query = props.value.trim().toLowerCase()
    if (query.length === 0) return options
    return options.filter(
      (opt) =>
        opt.value.toLowerCase().includes(query) ||
        opt.label.toLowerCase().includes(query) ||
        (opt.description?.toLowerCase().includes(query) ?? false),
    )
  }, [options, props.value])

  return (
    <div className="relative space-y-1" data-schema-widget="combobox">
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1">
          <input
            id={inputId}
            type="text"
            disabled={props.isDisabled}
            value={props.value}
            placeholder={props.placeholder ?? '输入或从实时列表选择...'}
            onFocus={() => setIsOpen(true)}
            onBlur={() => {
              // Delay close slightly so option button click completes before dropdown unmounts.
              setTimeout(() => setIsOpen(false), 150)
            }}
            onChange={(event) => {
              props.onChange(event.target.value)
              setIsOpen(true)
            }}
            className="w-full h-8 pl-2.5 pr-7 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)] disabled:opacity-50"
          />
          <button
            type="button"
            aria-label="展开实时候选项"
            disabled={props.isDisabled}
            onClick={() => setIsOpen((prev) => !prev)}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer disabled:opacity-50"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
        <button
          type="button"
          aria-label="刷新实时选项"
          disabled={props.isDisabled || isLoading}
          onClick={() => void loadOptions()}
          title={`从 ${props.optionsSource.rpc} 刷新列表`}
          className="inline-flex items-center justify-center h-8 w-8 shrink-0 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {errorMessage !== null ? (
        <p className="text-[11px] text-[var(--studio-warn)]">
          实时列表暂不可用（可直接手动输入）：{errorMessage}
        </p>
      ) : null}

      {isOpen && !props.isDisabled ? (
        <div
          role="listbox"
          className="absolute z-20 left-0 right-9 mt-1 max-h-56 overflow-y-auto rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] shadow-md py-1"
        >
          {filteredOptions.length === 0 ? (
            <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">
              {isLoading ? '正在拉取实时选项...' : '暂无匹配项，可直接手动输入自定义值'}
            </div>
          ) : (
            filteredOptions.map((opt) => {
              const isSelected = opt.value === props.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    props.onChange(opt.value)
                    setIsOpen(false)
                  }}
                  className={`w-full text-left px-3 py-1.5 text-xs flex flex-col gap-0.5 cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                      : 'text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium truncate">{opt.label}</span>
                    {opt.group ? (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)] shrink-0">
                        {opt.group}
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[11px] studio-mono opacity-75 truncate">
                    {opt.description ? `${opt.value} · ${opt.description}` : opt.value}
                  </div>
                </button>
              )
            })
          )}
        </div>
      ) : null}
    </div>
  )
}
