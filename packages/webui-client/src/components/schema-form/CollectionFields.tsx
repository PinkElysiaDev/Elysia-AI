import type {
  ControlPlaneProjectedConfigSchema,
  ControlPlaneUiOptionsSource,
} from '@elysia-ai/webui/contracts'
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react'
import {
  type JSX,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  type FloatingDropdownPosition,
  STUDIO_PORTAL_MENU_PROPS,
  StudioButton,
  StudioInput,
  useFloatingAnchorPosition,
} from '../ui/index.ts'
import {
  buildFloatingPopoverStyle,
  type DynamicComboboxOption,
  DynamicOptionsProvider,
  type DynamicOptionsState,
  FLOATING_DROPDOWN_OPTIONS,
  filterDynamicOptions,
  useFloatingMenuDismiss,
} from './DynamicComboboxField.tsx'
import {
  isPlainRecord,
  type JsonSchemaNode,
  resolveObjectFields,
  type SchemaFormNotifyFn,
  unwrapEffectiveSchema,
} from './schema-types.ts'

const MAX_TAG_LENGTH = 256
const TAG_SPLIT_PATTERN = /[\n,]/
const ITEM_KEY_PREFIX = 'item_'
const KEY_ENTER = 'Enter'
const KEY_COMMA = ','
const DEFAULT_TAGS_PLACEHOLDER = '输入条目后按回车添加（支持逗号分隔）'
const TAGS_LOADING_SUGGESTIONS_MESSAGE = '正在加载可选项...'
const TAGS_EMPTY_SUGGESTIONS_MESSAGE = '无更多可选条目，可直接输入添加'
const ADD_TAG_BUTTON_LABEL = '添加'
const REMOVE_TAG_ARIA_PREFIX = '移除 '
const KV_EMPTY_MESSAGE = '暂无键值对条目'
const DELETE_ENTRY_ARIA_PREFIX = '删除 '
const KV_KEY_PLACEHOLDER = '键名'
const KV_SECRET_VALUE_PLACEHOLDER = '密钥值'
const KV_VALUE_PLACEHOLDER = '值'
const KV_ADD_BUTTON_LABEL = '新增'
const DEFAULT_ENTRY_HEADLINE_PREFIX = '条目 #'
const MOVE_UP_ARIA_LABEL = '上移'
const MOVE_DOWN_ARIA_LABEL = '下移'
const DELETE_OBJECT_ENTRY_ARIA_LABEL = '删除条目'
const OBJECT_LIST_EMPTY_MESSAGE = '暂无条目，点击下方按钮新增。'
const ADD_OBJECT_ENTRY_LABEL = '新增条目'
const TAG_CHIP_CLASS =
  'inline-flex items-center gap-1 px-2 py-0.5 text-xs studio-mono rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]'
const KV_TABLE_CONTAINER_CLASS =
  'rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] divide-y divide-[var(--studio-hairline)] overflow-hidden'
const KV_ROW_GRID_CLASS = 'grid grid-cols-[1fr_1.4fr_auto] gap-2 p-2 items-center'
const OBJECT_LIST_EMPTY_CLASS =
  'px-3 py-3 text-xs text-[var(--studio-ink-muted)] rounded-[var(--studio-radius-sm)] border border-dashed border-[var(--studio-hairline-strong)]'

function handleTagDraftKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  draftTag: string,
  onCommitDraft: (rawText: string) => void,
): void {
  if (event.key !== KEY_ENTER && event.key !== KEY_COMMA) return
  event.preventDefault()
  onCommitDraft(draftTag)
}

function TagsSuggestionPopover(props: {
  readonly listboxId: string
  readonly menuRef: RefObject<HTMLDivElement | null>
  readonly position: FloatingDropdownPosition
  readonly isLoading: boolean
  readonly options: readonly DynamicComboboxOption[]
  readonly onSelectTag: (tag: string) => void
}): JSX.Element | null {
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={props.menuRef}
      {...STUDIO_PORTAL_MENU_PROPS}
      id={props.listboxId}
      role="listbox"
      style={buildFloatingPopoverStyle(props.position)}
      className="studio-glass-elevated z-[70] max-h-56 overflow-y-auto rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] py-1 shadow-[var(--studio-shadow-float)]"
    >
      {props.options.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">
          {props.isLoading ? TAGS_LOADING_SUGGESTIONS_MESSAGE : TAGS_EMPTY_SUGGESTIONS_MESSAGE}
        </div>
      ) : (
        props.options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="option"
            aria-selected={false}
            onPointerDown={(event) => {
              event.preventDefault()
              props.onSelectTag(option.value)
            }}
            className="w-full text-left px-3 py-1.5 text-xs flex flex-col gap-0.5 cursor-pointer text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)]"
          >
            <span className="font-medium studio-mono truncate">{option.label}</span>
            {option.description ? (
              <span className="text-[11px] text-[var(--studio-ink-muted)] truncate">
                {option.description}
              </span>
            ) : null}
          </button>
        ))
      )}
    </div>,
    document.body,
  )
}

function DynamicTagsInput(props: {
  readonly selectedTags: readonly string[]
  readonly draftTag: string
  readonly placeholder?: string
  readonly optionsState: DynamicOptionsState
  readonly onDraftChange: (nextDraft: string) => void
  readonly onCommitDraft: (rawText: string) => void
  readonly onSelectOption: (tag: string) => void
}): JSX.Element {
  const listboxId = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const inputWrapperRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [isOpen, setIsOpen] = useState(false)

  const selectedTagSet = useMemo(() => new Set(props.selectedTags), [props.selectedTags])
  const availableOptions = useMemo(() => {
    const unselected = props.optionsState.options.filter(
      (option) => !selectedTagSet.has(option.value),
    )
    return filterDynamicOptions(unselected, props.draftTag)
  }, [props.optionsState.options, selectedTagSet, props.draftTag])

  const { position: popoverPosition } = useFloatingAnchorPosition({
    isOpen,
    anchorRef: inputWrapperRef,
    menuRef,
    options: FLOATING_DROPDOWN_OPTIONS,
  })

  const closeMenu = useCallback((): void => {
    setIsOpen(false)
  }, [])

  useFloatingMenuDismiss({
    isOpen,
    anchorContainerRef: containerRef,
    menuRef,
    onDismiss: closeMenu,
  })

  return (
    <div ref={containerRef} className="relative flex items-center gap-1.5">
      <div ref={inputWrapperRef} className="flex-1 min-w-0">
        <StudioInput
          type="text"
          isMono
          role="combobox"
          aria-expanded={isOpen}
          aria-controls={isOpen ? listboxId : undefined}
          aria-autocomplete="list"
          value={props.draftTag}
          onFocus={() => setIsOpen(true)}
          onClick={() => setIsOpen(true)}
          onChange={(event) => {
            props.onDraftChange(event.target.value)
            setIsOpen(true)
          }}
          onKeyDown={(event) => handleTagDraftKeyDown(event, props.draftTag, props.onCommitDraft)}
          placeholder={props.placeholder ?? DEFAULT_TAGS_PLACEHOLDER}
        />
      </div>
      <StudioButton
        variant="secondary"
        size="md"
        icon={Plus}
        onClick={() => props.onCommitDraft(props.draftTag)}
      >
        {ADD_TAG_BUTTON_LABEL}
      </StudioButton>
      {isOpen && popoverPosition !== null && (
        <TagsSuggestionPopover
          listboxId={listboxId}
          menuRef={menuRef}
          position={popoverPosition}
          isLoading={props.optionsState.isLoading}
          options={availableOptions}
          onSelectTag={props.onSelectOption}
        />
      )}
    </div>
  )
}

function TagChipList(props: {
  readonly tags: readonly string[]
  readonly isDisabled?: boolean
  readonly onRemoveTag: (targetTag: string) => void
}): JSX.Element | null {
  if (props.tags.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {props.tags.map((tag) => (
        <span key={tag} className={TAG_CHIP_CLASS}>
          <span>{tag}</span>
          {!props.isDisabled && (
            <button
              type="button"
              aria-label={`${REMOVE_TAG_ARIA_PREFIX}${tag}`}
              onClick={() => props.onRemoveTag(tag)}
              className="text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </span>
      ))}
    </div>
  )
}

function StaticTagsInput(props: {
  readonly draftTag: string
  readonly placeholder?: string
  readonly onDraftChange: (nextDraft: string) => void
  readonly onCommitDraft: (rawText: string) => void
}): JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      <StudioInput
        type="text"
        isMono
        value={props.draftTag}
        onChange={(event) => props.onDraftChange(event.target.value)}
        onKeyDown={(event) => handleTagDraftKeyDown(event, props.draftTag, props.onCommitDraft)}
        placeholder={props.placeholder ?? DEFAULT_TAGS_PLACEHOLDER}
        className="flex-1"
      />
      <StudioButton
        variant="secondary"
        size="md"
        icon={Plus}
        onClick={() => props.onCommitDraft(props.draftTag)}
      >
        {ADD_TAG_BUTTON_LABEL}
      </StudioButton>
    </div>
  )
}

/** Editable string tag chips widget for `string[]` config fields with optional live RPC suggestions. */
export function TagsField(props: {
  readonly value: readonly string[]
  readonly onChange: (next: string[]) => void
  readonly placeholder?: string
  readonly isDisabled?: boolean
  readonly optionsSource?: ControlPlaneUiOptionsSource
  readonly rpcClient?: ControlPlaneRpcClient
  readonly rootValues?: Readonly<Record<string, unknown>>
  readonly parentPath?: readonly string[]
}): JSX.Element {
  const [draftTag, setDraftTag] = useState('')

  const appendTags = (rawTags: readonly string[]): void => {
    const mergedTags = [...props.value]
    let hasAdded = false
    for (const tag of rawTags) {
      if (tag.length > 0 && tag.length <= MAX_TAG_LENGTH && !mergedTags.includes(tag)) {
        mergedTags.push(tag)
        hasAdded = true
      }
    }
    if (hasAdded) props.onChange(mergedTags)
  }

  const commitDraftTags = (rawText: string): void => {
    const nextTags = rawText
      .split(TAG_SPLIT_PATTERN)
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && part.length <= MAX_TAG_LENGTH)
    if (nextTags.length === 0) return
    appendTags(nextTags)
    setDraftTag('')
  }

  const handleSelectSuggestedTag = (tag: string): void => {
    appendTags([tag])
    setDraftTag('')
  }

  const renderInputControl = (): JSX.Element | null => {
    if (props.isDisabled) return null
    if (props.optionsSource !== undefined && props.rpcClient !== undefined) {
      return (
        <DynamicOptionsProvider
          optionsSource={props.optionsSource}
          rpcClient={props.rpcClient}
          rootValues={props.rootValues}
          parentPath={props.parentPath}
        >
          {(optionsState) => (
            <DynamicTagsInput
              selectedTags={props.value}
              draftTag={draftTag}
              placeholder={props.placeholder}
              optionsState={optionsState}
              onDraftChange={setDraftTag}
              onCommitDraft={commitDraftTags}
              onSelectOption={handleSelectSuggestedTag}
            />
          )}
        </DynamicOptionsProvider>
      )
    }
    return (
      <StaticTagsInput
        draftTag={draftTag}
        placeholder={props.placeholder}
        onDraftChange={setDraftTag}
        onCommitDraft={commitDraftTags}
      />
    )
  }

  return (
    <div data-schema-widget="tags" className="space-y-2">
      <TagChipList
        tags={props.value}
        isDisabled={props.isDisabled}
        onRemoveTag={(targetTag) =>
          props.onChange(props.value.filter((existingTag) => existingTag !== targetTag))
        }
      />
      {renderInputControl()}
    </div>
  )
}

/** Editable key-value table widget for `Record<string, string>` maps (`headers`, `env`, etc.). */
export function KvTableField(props: {
  readonly value: Readonly<Record<string, unknown>>
  readonly onChange: (next: Record<string, string>) => void
  readonly isSecret?: boolean
  readonly isDisabled?: boolean
}): JSX.Element {
  const [draftKey, setDraftKey] = useState('')
  const [draftValue, setDraftValue] = useState('')

  const entries: readonly (readonly [string, string])[] = Object.entries(props.value).map(
    ([entryKey, rawValue]) => [entryKey, rawValue === undefined ? '' : String(rawValue)] as const,
  )

  const updateKeyValueEntry = (oldKey: string, nextKey: string, nextValue: string): void => {
    const nextEntries: [string, string][] = []
    for (const [entryKey, entryValue] of entries) {
      if (entryKey !== oldKey) {
        nextEntries.push([entryKey, entryValue])
      } else if (nextKey.length > 0) {
        nextEntries.push([nextKey, nextValue])
      }
    }
    props.onChange(Object.fromEntries(nextEntries))
  }

  const removeKeyValueEntry = (targetKey: string): void => {
    props.onChange(Object.fromEntries(entries.filter(([entryKey]) => entryKey !== targetKey)))
  }

  const appendKeyValueEntry = (): void => {
    const trimmedKey = draftKey.trim()
    if (trimmedKey.length === 0) return
    props.onChange({ ...Object.fromEntries(entries), [trimmedKey]: draftValue })
    setDraftKey('')
    setDraftValue('')
  }

  return (
    <div data-schema-widget="kv-table" className={KV_TABLE_CONTAINER_CLASS}>
      {entries.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">{KV_EMPTY_MESSAGE}</div>
      ) : (
        entries.map(([entryKey, entryValue]) => (
          <div key={entryKey} className={KV_ROW_GRID_CLASS}>
            <StudioInput
              type="text"
              size="sm"
              isMono
              disabled={props.isDisabled}
              value={entryKey}
              onChange={(event) => updateKeyValueEntry(entryKey, event.target.value, entryValue)}
            />
            <StudioInput
              type={props.isSecret ? 'password' : 'text'}
              size="sm"
              isMono
              disabled={props.isDisabled}
              value={entryValue}
              onChange={(event) => updateKeyValueEntry(entryKey, entryKey, event.target.value)}
            />
            {!props.isDisabled ? (
              <StudioButton
                variant="danger-ghost"
                size="sm"
                isIconOnly
                icon={Trash2}
                aria-label={`${DELETE_ENTRY_ARIA_PREFIX}${entryKey}`}
                onClick={() => removeKeyValueEntry(entryKey)}
              />
            ) : (
              <span />
            )}
          </div>
        ))
      )}

      {!props.isDisabled && (
        <div className={`${KV_ROW_GRID_CLASS} bg-[var(--studio-surface-subtle)]`}>
          <StudioInput
            type="text"
            size="sm"
            isMono
            value={draftKey}
            onChange={(event) => setDraftKey(event.target.value)}
            placeholder={KV_KEY_PLACEHOLDER}
          />
          <StudioInput
            type={props.isSecret ? 'password' : 'text'}
            size="sm"
            isMono
            value={draftValue}
            onChange={(event) => setDraftValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === KEY_ENTER) {
                event.preventDefault()
                appendKeyValueEntry()
              }
            }}
            placeholder={props.isSecret ? KV_SECRET_VALUE_PLACEHOLDER : KV_VALUE_PLACEHOLDER}
          />
          <StudioButton variant="secondary" size="sm" icon={Plus} onClick={appendKeyValueEntry}>
            {KV_ADD_BUTTON_LABEL}
          </StudioButton>
        </div>
      )}
    </div>
  )
}

/** Delegate callback injecting the recursive field renderer into `ObjectListField` without circular imports. */
export type NestedFieldRendererDelegate = (params: {
  readonly itemSchema: JsonSchemaNode
  readonly itemValue: Readonly<Record<string, unknown>>
  readonly onItemChange: (nextItem: Record<string, unknown>) => void
  readonly itemPath: readonly string[]
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly rpcClient: ControlPlaneRpcClient
  readonly entryId?: string
  readonly isDisabled?: boolean
  readonly onNotify?: SchemaFormNotifyFn
}) => JSX.Element

function buildDefaultObjectFromSchema(objectSchema: JsonSchemaNode): Record<string, unknown> {
  const defaultObject: Record<string, unknown> = {}
  const properties = objectSchema.properties ?? {}
  for (const [propertyKey, rawPropertySchema] of Object.entries(properties)) {
    const propertySchema = unwrapEffectiveSchema(rawPropertySchema)
    if (propertySchema.default !== undefined) {
      defaultObject[propertyKey] = propertySchema.default
    } else if (propertySchema.type === 'boolean') {
      defaultObject[propertyKey] = false
    } else if (propertySchema.type === 'string') {
      defaultObject[propertyKey] =
        Array.isArray(propertySchema.enum) && propertySchema.enum.length > 0
          ? propertySchema.enum[0]
          : ''
    } else if (propertySchema.type === 'array') {
      defaultObject[propertyKey] = []
    }
  }
  return defaultObject
}

function swapArrayEntries<T>(entries: T[], firstIndex: number, secondIndex: number): boolean {
  const firstValue = entries[firstIndex]
  const secondValue = entries[secondIndex]
  if (firstValue === undefined || secondValue === undefined) return false
  entries[firstIndex] = secondValue
  entries[secondIndex] = firstValue
  return true
}

function useStableItemKeys(itemCount: number) {
  const nextUidRef = useRef(0)
  const itemKeysRef = useRef<string[]>([])

  const allocateKey = (): string => {
    nextUidRef.current += 1
    return `${ITEM_KEY_PREFIX}${String(nextUidRef.current)}`
  }

  while (itemKeysRef.current.length < itemCount) {
    itemKeysRef.current.push(allocateKey())
  }
  if (itemKeysRef.current.length > itemCount) {
    itemKeysRef.current = itemKeysRef.current.slice(0, itemCount)
  }

  return {
    keys: itemKeysRef.current,
    swapKeys: (firstIndex: number, secondIndex: number): void => {
      swapArrayEntries(itemKeysRef.current, firstIndex, secondIndex)
    },
    removeKeyAt: (index: number): void => {
      itemKeysRef.current.splice(index, 1)
    },
    appendKey: (): void => {
      itemKeysRef.current.push(allocateKey())
    },
  }
}

function resolveEntryHeadline(
  entry: Readonly<Record<string, unknown>>,
  headlineFieldKey: string | undefined,
  entryIndex: number,
): string {
  const rawHeadline = headlineFieldKey !== undefined ? entry[headlineFieldKey] : undefined
  if (typeof rawHeadline === 'string' && rawHeadline.length > 0) return rawHeadline
  return `${DEFAULT_ENTRY_HEADLINE_PREFIX}${String(entryIndex + 1)}`
}

function ObjectListEntryRow(props: {
  readonly stableKey: string
  readonly headline: string
  readonly isFirst: boolean
  readonly isLast: boolean
  readonly isDisabled?: boolean
  readonly onMoveUp: () => void
  readonly onMoveDown: () => void
  readonly onDelete: () => void
  readonly fieldsNode: JSX.Element
}): JSX.Element {
  return (
    <div data-item-key={props.stableKey} className="py-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--studio-ink-primary)] truncate">
          {props.headline}
        </span>
        {!props.isDisabled && (
          <div className="flex items-center gap-1">
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={ArrowUp}
              disabled={props.isFirst}
              aria-label={MOVE_UP_ARIA_LABEL}
              onClick={props.onMoveUp}
            />
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={ArrowDown}
              disabled={props.isLast}
              aria-label={MOVE_DOWN_ARIA_LABEL}
              onClick={props.onMoveDown}
            />
            <StudioButton
              variant="danger-ghost"
              size="xs"
              isIconOnly
              icon={Trash2}
              aria-label={DELETE_OBJECT_ENTRY_ARIA_LABEL}
              onClick={props.onDelete}
            />
          </div>
        )}
      </div>
      {props.fieldsNode}
    </div>
  )
}

/** Editable ordered list of nested objects with stable generated React keys across reordering. */
export function ObjectListField(props: {
  readonly items: readonly unknown[]
  readonly itemSchema: JsonSchemaNode
  readonly path: readonly string[]
  readonly projectedSchema: ControlPlaneProjectedConfigSchema
  readonly rpcClient: ControlPlaneRpcClient
  readonly entryId?: string
  readonly isDisabled?: boolean
  readonly onChange: (nextItems: Record<string, unknown>[]) => void
  readonly onNotify?: SchemaFormNotifyFn
  readonly renderItemFields: NestedFieldRendererDelegate
}): JSX.Element {
  const normalizedEntries = props.items.map((entry) => (isPlainRecord(entry) ? entry : {}))
  const resolvedItemSchema = unwrapEffectiveSchema(props.itemSchema)
  const previewFields = resolveObjectFields(resolvedItemSchema, [], props.projectedSchema)
  const headlineFieldKey = previewFields[0]?.key
  const stableItemKeys = useStableItemKeys(normalizedEntries.length)

  const moveEntry = (entryIndex: number, delta: -1 | 1): void => {
    const targetIndex = entryIndex + delta
    if (targetIndex < 0 || targetIndex >= normalizedEntries.length) return
    const reorderedEntries = [...normalizedEntries]
    if (!swapArrayEntries(reorderedEntries, entryIndex, targetIndex)) return
    stableItemKeys.swapKeys(entryIndex, targetIndex)
    props.onChange(reorderedEntries)
  }

  const deleteEntry = (entryIndex: number): void => {
    stableItemKeys.removeKeyAt(entryIndex)
    props.onChange(normalizedEntries.filter((_, index) => index !== entryIndex))
  }

  const addEntry = (): void => {
    stableItemKeys.appendKey()
    props.onChange([...normalizedEntries, buildDefaultObjectFromSchema(resolvedItemSchema)])
  }

  return (
    <div data-schema-widget="object-list" className="space-y-3">
      {normalizedEntries.length === 0 ? (
        <div className={OBJECT_LIST_EMPTY_CLASS}>{OBJECT_LIST_EMPTY_MESSAGE}</div>
      ) : (
        <div className="divide-y divide-[var(--studio-hairline)] studio-hairline-t studio-hairline-b">
          {normalizedEntries.map((entry, entryIndex) => {
            const stableKey = stableItemKeys.keys[entryIndex] ?? `${ITEM_KEY_PREFIX}${entryIndex}`
            return (
              <ObjectListEntryRow
                key={stableKey}
                stableKey={stableKey}
                headline={resolveEntryHeadline(entry, headlineFieldKey, entryIndex)}
                isFirst={entryIndex === 0}
                isLast={entryIndex === normalizedEntries.length - 1}
                isDisabled={props.isDisabled}
                onMoveUp={() => moveEntry(entryIndex, -1)}
                onMoveDown={() => moveEntry(entryIndex, 1)}
                onDelete={() => deleteEntry(entryIndex)}
                fieldsNode={props.renderItemFields({
                  itemSchema: resolvedItemSchema,
                  itemValue: entry,
                  onItemChange: (nextEntry) => {
                    const updatedEntries = [...normalizedEntries]
                    updatedEntries[entryIndex] = nextEntry
                    props.onChange(updatedEntries)
                  },
                  itemPath: [...props.path, String(entryIndex)],
                  projectedSchema: props.projectedSchema,
                  rpcClient: props.rpcClient,
                  entryId: props.entryId,
                  isDisabled: props.isDisabled,
                  onNotify: props.onNotify,
                })}
              />
            )
          })}
        </div>
      )}

      {!props.isDisabled && (
        <StudioButton variant="secondary" size="sm" icon={Plus} onClick={addEntry}>
          {ADD_OBJECT_ENTRY_LABEL}
        </StudioButton>
      )}
    </div>
  )
}
