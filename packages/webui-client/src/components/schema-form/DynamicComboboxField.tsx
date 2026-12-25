import type { ControlPlaneUiOptionsSource } from '@elysia-ai/webui/contracts'
import { ChevronDown, RefreshCw } from 'lucide-react'
import {
  type FocusEvent,
  type JSX,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { extractErrorMessage } from '../../lib/display-labels.ts'
import { type ControlPlaneRpcClient, invokeClientRawRpc } from '../../lib/rpc-client.ts'
import {
  type FloatingDropdownPosition,
  STUDIO_PORTAL_MENU_PROPS,
  StudioButton,
  StudioInput,
  useFloatingAnchorPosition,
} from '../ui/index.ts'
import { extractRpcFieldParams, isPlainRecord } from './schema-types.ts'

const DEFAULT_ITEMS_PATH = 'items'
const NO_HIGHLIGHTED_OPTION = -1
const OPTION_ID_SEGMENT = '-opt-'
const DEFAULT_COMBOBOX_PLACEHOLDER = '输入或从列表选择...'
const LOAD_OPTIONS_FALLBACK_ERROR = '加载候选项失败'
const EXPAND_OPTIONS_ARIA_LABEL = '展开候选项'
const REFRESH_OPTIONS_ARIA_LABEL = '刷新候选项'
const LOADING_OPTIONS_MESSAGE = '正在加载候选项...'
const EMPTY_OPTIONS_MESSAGE = '暂无匹配项，可直接手动输入'
const COMBOBOX_DROPDOWN_OPTIONS = {
  offsetPx: 4,
  flipThresholdPx: 180,
} as const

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

function extractItemsArray(payload: unknown, itemsPath: string | undefined): readonly unknown[] {
  if (Array.isArray(payload)) return payload
  if (!isPlainRecord(payload)) return []
  const segments = (itemsPath ?? DEFAULT_ITEMS_PATH)
    .split('.')
    .filter((segment) => segment.length > 0)
  let cursor: unknown = payload
  for (const segment of segments) {
    if (!isPlainRecord(cursor)) return []
    cursor = cursor[segment]
  }
  return Array.isArray(cursor) ? cursor : []
}

function mapOptionsFromResponse(
  payload: unknown,
  source: ControlPlaneUiOptionsSource,
): readonly DynamicComboboxOption[] {
  const rawItems = extractItemsArray(payload, source.itemsPath)
  const options: DynamicComboboxOption[] = []
  const seenValues = new Set<string>()
  for (const item of rawItems) {
    if (!isPlainRecord(item)) continue
    const rawValue = item[source.valueField]
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') continue
    const serializedValue = String(rawValue)
    if (seenValues.has(serializedValue)) continue
    seenValues.add(serializedValue)
    const rawLabel = item[source.labelField]
    const rawDescription = source.descriptionField ? item[source.descriptionField] : undefined
    const rawGroup = source.groupField ? item[source.groupField] : undefined
    options.push({
      value: serializedValue,
      label: typeof rawLabel === 'string' && rawLabel.length > 0 ? rawLabel : serializedValue,
      ...(typeof rawDescription === 'string' && rawDescription.length > 0
        ? { description: rawDescription }
        : {}),
      ...(typeof rawGroup === 'string' && rawGroup.length > 0 ? { group: rawGroup } : {}),
    })
  }
  return options
}

function formatComboboxOptionId(listboxId: string, index: number): string {
  return `${listboxId}${OPTION_ID_SEGMENT}${String(index)}`
}

function DynamicComboboxPopover(props: {
  readonly listboxId: string
  readonly listboxRef: RefObject<HTMLDivElement | null>
  readonly position: FloatingDropdownPosition
  readonly isLoading: boolean
  readonly options: readonly DynamicComboboxOption[]
  readonly selectedValue: string
  readonly highlightedIndex: number
  readonly onSelectOption: (nextValue: string) => void
}): JSX.Element | null {
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={props.listboxRef}
      {...STUDIO_PORTAL_MENU_PROPS}
      id={props.listboxId}
      role="listbox"
      style={{
        position: 'fixed',
        pointerEvents: 'auto',
        left: props.position.left,
        width: props.position.width,
        ...(props.position.isFlipped
          ? { bottom: props.position.bottom }
          : { top: props.position.top }),
      }}
      className="studio-glass-elevated z-[70] max-h-56 overflow-y-auto rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] py-1 shadow-[var(--studio-shadow-float)]"
    >
      {props.options.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">
          {props.isLoading ? LOADING_OPTIONS_MESSAGE : EMPTY_OPTIONS_MESSAGE}
        </div>
      ) : (
        props.options.map((option, index) => {
          const isSelected = option.value === props.selectedValue
          const isHighlighted = index === props.highlightedIndex
          return (
            <button
              key={option.value}
              id={formatComboboxOptionId(props.listboxId, index)}
              type="button"
              role="option"
              aria-selected={isSelected}
              onPointerDown={(event) => {
                event.preventDefault()
                props.onSelectOption(option.value)
              }}
              className={`w-full text-left px-3 py-1.5 text-xs flex flex-col gap-0.5 cursor-pointer ${
                isSelected || isHighlighted
                  ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                  : 'text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium truncate">{option.label}</span>
                {option.group ? (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)] shrink-0">
                    {option.group}
                  </span>
                ) : null}
              </div>
              <div className="text-[11px] studio-mono opacity-75 truncate">
                {option.description ? `${option.value} · ${option.description}` : option.value}
              </div>
            </button>
          )
        })
      )}
    </div>,
    document.body,
  )
}

/**
 * Live RPC-backed combobox with keyboard navigation (ArrowUp/ArrowDown/Enter/Escape),
 * pointer-safe selection, and custom text entry.
 */
export function DynamicComboboxField(props: DynamicComboboxFieldProps): JSX.Element {
  const inputId = useId()
  const listboxId = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const inputWrapperRef = useRef<HTMLDivElement | null>(null)
  const listboxRef = useRef<HTMLDivElement | null>(null)
  const [options, setOptions] = useState<readonly DynamicComboboxOption[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [isOpen, setIsOpen] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(NO_HIGHLIGHTED_OPTION)

  const isMenuVisible = isOpen && !props.isDisabled
  const { position: popoverPosition } = useFloatingAnchorPosition({
    isOpen: isMenuVisible,
    anchorRef: inputWrapperRef,
    menuRef: listboxRef,
    options: COMBOBOX_DROPDOWN_OPTIONS,
  })

  const rpcParamsKey = useMemo(
    () =>
      JSON.stringify(
        extractRpcFieldParams(
          props.optionsSource.paramsFromFields,
          props.rootValues,
          props.parentPath,
        ),
      ),
    [props.optionsSource.paramsFromFields, props.rootValues, props.parentPath],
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
      setErrorMessage(extractErrorMessage(error, LOAD_OPTIONS_FALLBACK_ERROR))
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
      (option) =>
        option.value.toLowerCase().includes(query) ||
        option.label.toLowerCase().includes(query) ||
        (option.description?.toLowerCase().includes(query) ?? false),
    )
  }, [options, props.value])

  const selectOption = (nextValue: string): void => {
    props.onChange(nextValue)
    setIsOpen(false)
    setHighlightedIndex(NO_HIGHLIGHTED_OPTION)
  }

  const handleInputBlur = (event: FocusEvent<HTMLInputElement>): void => {
    const nextTarget = event.relatedTarget as Node | null
    if (
      nextTarget !== null &&
      (containerRef.current?.contains(nextTarget) || listboxRef.current?.contains(nextTarget))
    ) {
      return
    }
    setIsOpen(false)
    setHighlightedIndex(NO_HIGHLIGHTED_OPTION)
  }

  const moveHighlight = (delta: 1 | -1): void => {
    if (!isOpen) {
      setIsOpen(true)
      setHighlightedIndex(
        filteredOptions.length === 0
          ? NO_HIGHLIGHTED_OPTION
          : delta === 1
            ? 0
            : filteredOptions.length - 1,
      )
      return
    }
    if (filteredOptions.length === 0) return
    setHighlightedIndex((prev) => {
      if (delta === 1) return prev + 1 >= filteredOptions.length ? 0 : prev + 1
      return prev <= 0 ? filteredOptions.length - 1 : prev - 1
    })
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      if (!isOpen) return
      event.preventDefault()
      setIsOpen(false)
      setHighlightedIndex(NO_HIGHLIGHTED_OPTION)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveHighlight(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Enter' && isOpen && highlightedIndex >= 0) {
      const target = filteredOptions[highlightedIndex]
      if (!target) return
      event.preventDefault()
      selectOption(target.value)
    }
  }

  const activeOptionId =
    isOpen && highlightedIndex >= 0 && highlightedIndex < filteredOptions.length
      ? formatComboboxOptionId(listboxId, highlightedIndex)
      : undefined

  return (
    <div ref={containerRef} className="relative space-y-1" data-schema-widget="combobox">
      <div className="flex items-center gap-1.5">
        <div ref={inputWrapperRef} className="relative flex-1">
          <StudioInput
            id={inputId}
            type="text"
            isMono
            role="combobox"
            aria-expanded={isOpen}
            aria-controls={isOpen ? listboxId : undefined}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            disabled={props.isDisabled}
            value={props.value}
            placeholder={props.placeholder ?? DEFAULT_COMBOBOX_PLACEHOLDER}
            onFocus={() => setIsOpen(true)}
            onBlur={handleInputBlur}
            onKeyDown={handleInputKeyDown}
            onChange={(event) => {
              props.onChange(event.target.value)
              setIsOpen(true)
              setHighlightedIndex(NO_HIGHLIGHTED_OPTION)
            }}
            className="pr-7"
          />
          <button
            type="button"
            aria-label={EXPAND_OPTIONS_ARIA_LABEL}
            disabled={props.isDisabled}
            onPointerDown={(event) => {
              event.preventDefault()
              setIsOpen((prev) => !prev)
            }}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer disabled:opacity-50"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
        <StudioButton
          variant="secondary"
          size="md"
          isIconOnly
          icon={RefreshCw}
          aria-label={REFRESH_OPTIONS_ARIA_LABEL}
          title={REFRESH_OPTIONS_ARIA_LABEL}
          isLoading={isLoading}
          disabled={props.isDisabled}
          onClick={() => void loadOptions()}
        />
      </div>

      {errorMessage !== null ? (
        <p className="text-[11px] text-[var(--studio-warn)]">
          候选项加载失败（可直接手动输入）：{errorMessage}
        </p>
      ) : null}

      {isMenuVisible && popoverPosition !== null && (
        <DynamicComboboxPopover
          listboxId={listboxId}
          listboxRef={listboxRef}
          position={popoverPosition}
          isLoading={isLoading}
          options={filteredOptions}
          selectedValue={props.value}
          highlightedIndex={highlightedIndex}
          onSelectOption={selectOption}
        />
      )}
    </div>
  )
}
