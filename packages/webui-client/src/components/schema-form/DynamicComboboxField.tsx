import type { ControlPlaneUiOptionsSource } from '@elysia-ai/webui/contracts'
import { QueryClientContext, useQuery } from '@tanstack/react-query'
import { Check, ChevronDown, RefreshCw } from 'lucide-react'
import {
  type CSSProperties,
  type FocusEvent,
  Fragment,
  type JSX,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { extractErrorMessage } from '../../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  invokeClientRawRpc,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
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
const UNGROUPED_SECTION_KEY_PREFIX = 'ungrouped-'
const KEY_ESCAPE = 'Escape'
const KEY_ARROW_DOWN = 'ArrowDown'
const KEY_ARROW_UP = 'ArrowUp'
const KEY_ENTER = 'Enter'
const DEFAULT_COMBOBOX_PLACEHOLDER = '输入或从列表选择...'
const LOAD_OPTIONS_FALLBACK_ERROR = '加载候选项失败'
const LOAD_OPTIONS_ERROR_PREFIX = '候选项加载失败（可直接手动输入）：'
const EXPAND_OPTIONS_ARIA_LABEL = '展开候选项'
const REFRESH_OPTIONS_ARIA_LABEL = '刷新候选项'
const LOADING_OPTIONS_MESSAGE = '正在加载候选项...'
const EMPTY_OPTIONS_MESSAGE = '暂无匹配项，可直接手动输入'
const EMPTY_DYNAMIC_OPTIONS: readonly DynamicComboboxOption[] = []

/** Shared floating dropdown positioning defaults for schema-form combobox and tag popovers. */
export const FLOATING_DROPDOWN_OPTIONS = {
  offsetPx: 4,
  flipThresholdPx: 180,
} as const

/**
 * Build fixed viewport positioning styles for a portaled floating listbox popover.
 *
 * @param position - Computed anchor position from {@link useFloatingAnchorPosition}.
 * @returns Inline CSS properties anchoring the popover above or below its trigger.
 */
export function buildFloatingPopoverStyle(position: FloatingDropdownPosition): CSSProperties {
  return {
    position: 'fixed',
    pointerEvents: 'auto',
    left: position.left,
    width: position.width,
    ...(position.isFlipped ? { bottom: position.bottom } : { top: position.top }),
  }
}

/** Single normalized option item extracted from an RPC `optionsSource` response. */
export interface DynamicComboboxOption {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly group?: string
}

/** Reactive option list state exposed by {@link DynamicOptionsProvider}. */
export interface DynamicOptionsState {
  readonly options: readonly DynamicComboboxOption[]
  readonly isLoading: boolean
  readonly errorMessage: string | null
  readonly refetch: () => void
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

interface GroupedOptionSection {
  readonly group?: string
  readonly startIndex: number
  readonly options: readonly DynamicComboboxOption[]
}

function extractItemsArray(payload: unknown, itemsPath: string | undefined): readonly unknown[] {
  if (Array.isArray(payload)) return payload
  if (!isPlainRecord(payload)) return []
  const segments = (itemsPath ?? DEFAULT_ITEMS_PATH)
    .split('.')
    .filter((segment) => segment.length > 0)
  let currentNode: unknown = payload
  for (const segment of segments) {
    if (!isPlainRecord(currentNode)) return []
    currentNode = currentNode[segment]
  }
  return Array.isArray(currentNode) ? currentNode : []
}

function mapOptionsFromResponse(
  payload: unknown,
  source: ControlPlaneUiOptionsSource,
): readonly DynamicComboboxOption[] {
  const rawOptions = extractItemsArray(payload, source.itemsPath)
  const options: DynamicComboboxOption[] = []
  const seenValues = new Set<string>()
  for (const rawOption of rawOptions) {
    if (!isPlainRecord(rawOption)) continue
    const rawValue = rawOption[source.valueField]
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') continue
    const serializedValue = String(rawValue)
    if (seenValues.has(serializedValue)) continue
    seenValues.add(serializedValue)
    const rawLabel = rawOption[source.labelField]
    const rawDescription = source.descriptionField ? rawOption[source.descriptionField] : undefined
    const rawGroup = source.groupField ? rawOption[source.groupField] : undefined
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

async function fetchDynamicOptions(
  rpcClient: ControlPlaneRpcClient,
  optionsSource: ControlPlaneUiOptionsSource,
  rpcParamsKey: string,
  signal?: AbortSignal,
): Promise<readonly DynamicComboboxOption[]> {
  const parsedParams = JSON.parse(rpcParamsKey) as Readonly<Record<string, unknown>>
  const responsePayload = await invokeClientRawRpc(
    rpcClient,
    optionsSource.rpc,
    parsedParams,
    signal,
  )
  return mapOptionsFromResponse(responsePayload, optionsSource)
}

function isNodeInsideMenu(
  target: Node | null,
  anchorContainerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
): boolean {
  return (
    target !== null &&
    Boolean(anchorContainerRef.current?.contains(target) || menuRef.current?.contains(target))
  )
}

type HighlightDirection = 1 | -1

function resolveNextHighlightIndex(
  currentIndex: number,
  optionCount: number,
  direction: HighlightDirection,
): number {
  if (optionCount === 0) return NO_HIGHLIGHTED_OPTION
  if (direction === 1) return currentIndex + 1 >= optionCount ? 0 : currentIndex + 1
  return currentIndex <= 0 ? optionCount - 1 : currentIndex - 1
}

function formatComboboxOptionId(listboxId: string, index: number): string {
  return `${listboxId}${OPTION_ID_SEGMENT}${String(index)}`
}

/**
 * Filter dynamic options case-insensitively against value, label, group, and description.
 *
 * @param options - Normalized dynamic options list.
 * @param rawQuery - User-entered search text.
 * @returns Matching options preserving original order.
 */
export function filterDynamicOptions(
  options: readonly DynamicComboboxOption[],
  rawQuery: string,
): readonly DynamicComboboxOption[] {
  const normalizedQuery = rawQuery.trim().toLowerCase()
  if (normalizedQuery.length === 0) return options
  return options.filter(
    (option) =>
      option.value.toLowerCase().includes(normalizedQuery) ||
      option.label.toLowerCase().includes(normalizedQuery) ||
      (option.group?.toLowerCase().includes(normalizedQuery) ?? false) ||
      (option.description?.toLowerCase().includes(normalizedQuery) ?? false),
  )
}

/**
 * Dismiss a portaled floating menu on outside `pointerdown` or `Escape` key press.
 *
 * @param params - Active open state, anchor/menu refs, and dismissal callback.
 */
export function useFloatingMenuDismiss(params: {
  readonly isOpen: boolean
  readonly anchorContainerRef: RefObject<HTMLElement | null>
  readonly menuRef: RefObject<HTMLElement | null>
  readonly onDismiss: () => void
}): void {
  const { isOpen, anchorContainerRef, menuRef, onDismiss } = params
  useEffect(() => {
    if (!isOpen) return
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target === null || isNodeInsideMenu(target, anchorContainerRef, menuRef)) return
      onDismiss()
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== KEY_ESCAPE) return
      event.preventDefault()
      onDismiss()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, anchorContainerRef, menuRef, onDismiss])
}

function groupDynamicOptions(options: readonly DynamicComboboxOption[]): {
  readonly orderedOptions: readonly DynamicComboboxOption[]
  readonly sections: readonly GroupedOptionSection[]
} {
  const hasAnyGroup = options.some((option) => Boolean(option.group))
  if (!hasAnyGroup) {
    return {
      orderedOptions: options,
      sections: options.length > 0 ? [{ startIndex: 0, options }] : [],
    }
  }
  const buckets = new Map<string, DynamicComboboxOption[]>()
  for (const option of options) {
    const groupKey = option.group ?? ''
    const existing = buckets.get(groupKey)
    if (existing) {
      existing.push(option)
    } else {
      buckets.set(groupKey, [option])
    }
  }
  const orderedOptions: DynamicComboboxOption[] = []
  const sections: GroupedOptionSection[] = []
  for (const [groupKey, groupOptions] of buckets.entries()) {
    sections.push({
      ...(groupKey.length > 0 ? { group: groupKey } : {}),
      startIndex: orderedOptions.length,
      options: groupOptions,
    })
    orderedOptions.push(...groupOptions)
  }
  return { orderedOptions, sections }
}

function QueryBackedDynamicOptions(props: {
  readonly optionsSource: ControlPlaneUiOptionsSource
  readonly rpcClient: ControlPlaneRpcClient
  readonly rpcParamsKey: string
  readonly children: (state: DynamicOptionsState) => JSX.Element
}): JSX.Element {
  const { optionsSource, rpcClient, rpcParamsKey } = props
  const optionsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.dynamicOptions(optionsSource.rpc, rpcParamsKey),
    queryFn: ({ signal }) => fetchDynamicOptions(rpcClient, optionsSource, rpcParamsKey, signal),
  })

  return props.children({
    options: optionsQuery.data ?? EMPTY_DYNAMIC_OPTIONS,
    isLoading: optionsQuery.isFetching,
    errorMessage:
      optionsQuery.error !== null
        ? extractErrorMessage(optionsQuery.error, LOAD_OPTIONS_FALLBACK_ERROR)
        : null,
    refetch: () => {
      void optionsQuery.refetch()
    },
  })
}

function StandaloneDynamicOptions(props: {
  readonly optionsSource: ControlPlaneUiOptionsSource
  readonly rpcClient: ControlPlaneRpcClient
  readonly rpcParamsKey: string
  readonly children: (state: DynamicOptionsState) => JSX.Element
}): JSX.Element {
  const { optionsSource, rpcClient, rpcParamsKey } = props
  const [options, setOptions] = useState<readonly DynamicComboboxOption[]>(EMPTY_DYNAMIC_OPTIONS)
  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const loadOptions = useCallback(async () => {
    setIsLoading(true)
    setErrorMessage(null)
    try {
      setOptions(await fetchDynamicOptions(rpcClient, optionsSource, rpcParamsKey))
    } catch (error: unknown) {
      setErrorMessage(extractErrorMessage(error, LOAD_OPTIONS_FALLBACK_ERROR))
    } finally {
      setIsLoading(false)
    }
  }, [rpcClient, optionsSource, rpcParamsKey])

  useEffect(() => {
    void loadOptions()
  }, [loadOptions])

  return props.children({
    options,
    isLoading,
    errorMessage,
    refetch: () => {
      void loadOptions()
    },
  })
}

/**
 * Load declarative RPC `optionsSource` items via TanStack Query when a `QueryClientProvider`
 * is present, falling back to local component state in isolated renders without a provider.
 */
export function DynamicOptionsProvider(props: {
  readonly optionsSource: ControlPlaneUiOptionsSource
  readonly rpcClient: ControlPlaneRpcClient
  readonly rootValues?: Readonly<Record<string, unknown>>
  readonly parentPath?: readonly string[]
  readonly children: (state: DynamicOptionsState) => JSX.Element
}): JSX.Element {
  const queryClient = useContext(QueryClientContext)
  const rpcParamsKey = useMemo(
    () =>
      JSON.stringify(
        extractRpcFieldParams(
          props.optionsSource.paramsFromFields,
          props.rootValues ?? {},
          props.parentPath,
        ),
      ),
    [props.optionsSource.paramsFromFields, props.rootValues, props.parentPath],
  )

  if (queryClient !== undefined) {
    return (
      <QueryBackedDynamicOptions
        optionsSource={props.optionsSource}
        rpcClient={props.rpcClient}
        rpcParamsKey={rpcParamsKey}
      >
        {props.children}
      </QueryBackedDynamicOptions>
    )
  }
  return (
    <StandaloneDynamicOptions
      optionsSource={props.optionsSource}
      rpcClient={props.rpcClient}
      rpcParamsKey={rpcParamsKey}
    >
      {props.children}
    </StandaloneDynamicOptions>
  )
}

function DynamicComboboxOptionButton(props: {
  readonly id: string
  readonly option: DynamicComboboxOption
  readonly isSelected: boolean
  readonly isHighlighted: boolean
  readonly onSelectOption: (nextValue: string) => void
}): JSX.Element {
  const { option, isSelected, isHighlighted } = props
  return (
    <button
      id={props.id}
      type="button"
      role="option"
      aria-selected={isSelected}
      onPointerDown={(event) => {
        event.preventDefault()
        props.onSelectOption(option.value)
      }}
      className={`w-full text-left px-3 py-1.5 text-xs flex items-start justify-between gap-2 cursor-pointer ${
        isSelected || isHighlighted
          ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
          : 'text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]'
      }`}
    >
      <div className="min-w-0 flex-1 flex flex-col gap-0.5">
        <span className="font-medium truncate">{option.label}</span>
        <span className="text-[11px] studio-mono opacity-75 truncate">
          {option.description ? `${option.value} · ${option.description}` : option.value}
        </span>
      </div>
      {isSelected && (
        <Check aria-hidden className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--studio-accent)]" />
      )}
    </button>
  )
}

function DynamicComboboxPopover(props: {
  readonly listboxId: string
  readonly listboxRef: RefObject<HTMLDivElement | null>
  readonly position: FloatingDropdownPosition
  readonly isLoading: boolean
  readonly sections: readonly GroupedOptionSection[]
  readonly selectedValue: string
  readonly highlightedIndex: number
  readonly shouldShowOfflineHint: boolean
  readonly onSelectOption: (nextValue: string) => void
}): JSX.Element | null {
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={props.listboxRef}
      {...STUDIO_PORTAL_MENU_PROPS}
      id={props.listboxId}
      role="listbox"
      style={buildFloatingPopoverStyle(props.position)}
      className="studio-glass-elevated z-[70] max-h-60 overflow-y-auto rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] py-1 shadow-[var(--studio-shadow-float)]"
    >
      {props.shouldShowOfflineHint && (
        <div className="px-3 py-1.5 mb-1 border-b border-[var(--studio-hairline)] text-[11px] text-[var(--studio-warn)] bg-[var(--studio-warn-soft)]">
          当前配置值 &quot;{props.selectedValue}&quot; 未在线，可从下方已注册渠道中选择
        </div>
      )}
      {props.sections.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">
          {props.isLoading ? LOADING_OPTIONS_MESSAGE : EMPTY_OPTIONS_MESSAGE}
        </div>
      ) : (
        props.sections.map((section, sectionIndex) => (
          <Fragment key={section.group ?? `${UNGROUPED_SECTION_KEY_PREFIX}${String(sectionIndex)}`}>
            {section.group !== undefined && (
              <div
                role="presentation"
                className="studio-overline px-3 pt-2 pb-1 text-[10px] select-none"
              >
                {section.group}
              </div>
            )}
            {section.options.map((option, optionIndex) => {
              const flatIndex = section.startIndex + optionIndex
              return (
                <DynamicComboboxOptionButton
                  key={option.value}
                  id={formatComboboxOptionId(props.listboxId, flatIndex)}
                  option={option}
                  isSelected={option.value === props.selectedValue}
                  isHighlighted={flatIndex === props.highlightedIndex}
                  onSelectOption={props.onSelectOption}
                />
              )
            })}
          </Fragment>
        ))
      )}
    </div>,
    document.body,
  )
}

function DynamicComboboxInputRow(props: {
  readonly inputId: string
  readonly listboxId: string
  readonly inputWrapperRef: RefObject<HTMLDivElement | null>
  readonly activeOptionId: string | undefined
  readonly value: string
  readonly placeholder: string | undefined
  readonly isOpen: boolean
  readonly isDisabled: boolean | undefined
  readonly isLoading: boolean
  readonly onFocusOpen: () => void
  readonly onToggleMenu: () => void
  readonly onBlur: (event: FocusEvent<HTMLInputElement>) => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
  readonly onInputChange: (nextValue: string) => void
  readonly onRefresh: () => void
}): JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      <div ref={props.inputWrapperRef} className="relative flex-1">
        <StudioInput
          id={props.inputId}
          type="text"
          isMono
          role="combobox"
          aria-expanded={props.isOpen}
          aria-controls={props.isOpen ? props.listboxId : undefined}
          aria-activedescendant={props.activeOptionId}
          aria-autocomplete="list"
          disabled={props.isDisabled}
          value={props.value}
          placeholder={props.placeholder ?? DEFAULT_COMBOBOX_PLACEHOLDER}
          onFocus={props.onFocusOpen}
          onClick={() => {
            if (!props.isOpen) props.onFocusOpen()
          }}
          onBlur={props.onBlur}
          onKeyDown={props.onKeyDown}
          onChange={(event) => props.onInputChange(event.target.value)}
          className="pr-7"
        />
        <button
          type="button"
          aria-label={EXPAND_OPTIONS_ARIA_LABEL}
          disabled={props.isDisabled}
          onPointerDown={(event) => {
            event.preventDefault()
            props.onToggleMenu()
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
        isLoading={props.isLoading}
        disabled={props.isDisabled}
        onClick={props.onRefresh}
      />
    </div>
  )
}

function DynamicComboboxControl(
  props: DynamicComboboxFieldProps & { readonly optionsState: DynamicOptionsState },
): JSX.Element {
  const { optionsState } = props
  const inputId = useId()
  const listboxId = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const inputWrapperRef = useRef<HTMLDivElement | null>(null)
  const listboxRef = useRef<HTMLDivElement | null>(null)
  const [isOpen, setIsOpen] = useState(false)
  const [isTypingFilterActive, setIsTypingFilterActive] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(NO_HIGHLIGHTED_OPTION)

  const isMenuVisible = isOpen && !props.isDisabled
  const { position: popoverPosition } = useFloatingAnchorPosition({
    isOpen: isMenuVisible,
    anchorRef: inputWrapperRef,
    menuRef: listboxRef,
    options: FLOATING_DROPDOWN_OPTIONS,
  })

  const filteredOptions = useMemo(
    () =>
      isTypingFilterActive
        ? filterDynamicOptions(optionsState.options, props.value)
        : optionsState.options,
    [isTypingFilterActive, optionsState.options, props.value],
  )
  const { orderedOptions, sections } = useMemo(
    () => groupDynamicOptions(filteredOptions),
    [filteredOptions],
  )

  const shouldShowOfflineHint =
    !isTypingFilterActive &&
    props.value.trim().length > 0 &&
    optionsState.options.length > 0 &&
    !optionsState.options.some((option) => option.value === props.value)

  const openMenuWithFullList = useCallback((): void => {
    setIsOpen(true)
    setIsTypingFilterActive(false)
    setHighlightedIndex(NO_HIGHLIGHTED_OPTION)
  }, [])

  const closeMenu = useCallback((): void => {
    setIsOpen(false)
    setIsTypingFilterActive(false)
    setHighlightedIndex(NO_HIGHLIGHTED_OPTION)
  }, [])

  useFloatingMenuDismiss({
    isOpen: isMenuVisible,
    anchorContainerRef: containerRef,
    menuRef: listboxRef,
    onDismiss: closeMenu,
  })

  const selectOption = (nextValue: string): void => {
    props.onChange(nextValue)
    closeMenu()
  }

  const handleInputBlur = (event: FocusEvent<HTMLInputElement>): void => {
    if (isNodeInsideMenu(event.relatedTarget as Node | null, containerRef, listboxRef)) return
    closeMenu()
  }

  const moveHighlight = (direction: HighlightDirection): void => {
    if (!isOpen) {
      setIsOpen(true)
      setIsTypingFilterActive(false)
      setHighlightedIndex(
        resolveNextHighlightIndex(NO_HIGHLIGHTED_OPTION, orderedOptions.length, direction),
      )
      return
    }
    setHighlightedIndex((previousIndex) =>
      resolveNextHighlightIndex(previousIndex, orderedOptions.length, direction),
    )
  }

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === KEY_ESCAPE) {
      if (!isOpen) return
      event.preventDefault()
      closeMenu()
      return
    }
    if (event.key === KEY_ARROW_DOWN || event.key === KEY_ARROW_UP) {
      event.preventDefault()
      moveHighlight(event.key === KEY_ARROW_DOWN ? 1 : -1)
      return
    }
    if (event.key === KEY_ENTER && isOpen && highlightedIndex >= 0) {
      const highlightedOption = orderedOptions[highlightedIndex]
      if (!highlightedOption) return
      event.preventDefault()
      selectOption(highlightedOption.value)
    }
  }

  const activeOptionId =
    isOpen && highlightedIndex >= 0 && highlightedIndex < orderedOptions.length
      ? formatComboboxOptionId(listboxId, highlightedIndex)
      : undefined

  return (
    <div ref={containerRef} className="relative space-y-1" data-schema-widget="combobox">
      <DynamicComboboxInputRow
        inputId={inputId}
        listboxId={listboxId}
        inputWrapperRef={inputWrapperRef}
        activeOptionId={activeOptionId}
        value={props.value}
        placeholder={props.placeholder}
        isOpen={isOpen}
        isDisabled={props.isDisabled}
        isLoading={optionsState.isLoading}
        onFocusOpen={openMenuWithFullList}
        onToggleMenu={() => {
          if (isOpen) closeMenu()
          else openMenuWithFullList()
        }}
        onBlur={handleInputBlur}
        onKeyDown={handleInputKeyDown}
        onInputChange={(nextValue) => {
          props.onChange(nextValue)
          setIsOpen(true)
          setIsTypingFilterActive(true)
          setHighlightedIndex(NO_HIGHLIGHTED_OPTION)
        }}
        onRefresh={() => {
          optionsState.refetch()
          openMenuWithFullList()
        }}
      />

      {optionsState.errorMessage !== null && (
        <p className="text-[11px] text-[var(--studio-warn)]">
          {LOAD_OPTIONS_ERROR_PREFIX}
          {optionsState.errorMessage}
        </p>
      )}

      {isMenuVisible && popoverPosition !== null && (
        <DynamicComboboxPopover
          listboxId={listboxId}
          listboxRef={listboxRef}
          position={popoverPosition}
          isLoading={optionsState.isLoading}
          sections={sections}
          selectedValue={props.value}
          highlightedIndex={highlightedIndex}
          shouldShowOfflineHint={shouldShowOfflineHint}
          onSelectOption={selectOption}
        />
      )}
    </div>
  )
}

/**
 * Live RPC-backed combobox displaying all registered provider/model options grouped by
 * provider on open, filtering only during active typing, with keyboard & outside-click dismissal.
 */
export function DynamicComboboxField(props: DynamicComboboxFieldProps): JSX.Element {
  return (
    <DynamicOptionsProvider
      optionsSource={props.optionsSource}
      rpcClient={props.rpcClient}
      rootValues={props.rootValues}
      parentPath={props.parentPath}
    >
      {(optionsState) => <DynamicComboboxControl {...props} optionsState={optionsState} />}
    </DynamicOptionsProvider>
  )
}
