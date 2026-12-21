import type { ControlPlaneProjectedConfigSchema } from '@elysia-ai/webui/contracts'
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react'
import { type JSX, useRef, useState } from 'react'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import { StudioButton, StudioInput } from '../ui/index.ts'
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
const TAG_CHIP_CLASS =
  'inline-flex items-center gap-1 px-2 py-0.5 text-xs studio-mono rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]'
const KV_TABLE_CONTAINER_CLASS =
  'rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] divide-y divide-[var(--studio-hairline)] overflow-hidden'
const KV_ROW_GRID_CLASS = 'grid grid-cols-[1fr_1.4fr_auto] gap-2 p-2 items-center'
const OBJECT_LIST_EMPTY_CLASS =
  'px-3 py-3 text-xs text-[var(--studio-ink-muted)] rounded-[var(--studio-radius-sm)] border border-dashed border-[var(--studio-hairline-strong)]'

/** Editable string tag chips widget for `string[]` config fields. */
export function TagsField(props: {
  readonly value: readonly string[]
  readonly onChange: (next: string[]) => void
  readonly placeholder?: string
  readonly isDisabled?: boolean
}): JSX.Element {
  const [draftTag, setDraftTag] = useState('')

  const commitDraftTags = (rawText: string): void => {
    const nextTags = rawText
      .split(TAG_SPLIT_PATTERN)
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && part.length <= MAX_TAG_LENGTH)
    if (nextTags.length === 0) return
    const mergedTags = [...props.value]
    for (const tag of nextTags) {
      if (!mergedTags.includes(tag)) mergedTags.push(tag)
    }
    props.onChange(mergedTags)
    setDraftTag('')
  }

  return (
    <div data-schema-widget="tags" className="space-y-2">
      {props.value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {props.value.map((tag) => (
            <span key={tag} className={TAG_CHIP_CLASS}>
              <span>{tag}</span>
              {!props.isDisabled ? (
                <button
                  type="button"
                  aria-label={`移除 ${tag}`}
                  onClick={() =>
                    props.onChange(props.value.filter((existingTag) => existingTag !== tag))
                  }
                  className="text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
      {!props.isDisabled ? (
        <div className="flex items-center gap-1.5">
          <StudioInput
            type="text"
            isMono
            value={draftTag}
            onChange={(event) => setDraftTag(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === KEY_ENTER || event.key === KEY_COMMA) {
                event.preventDefault()
                commitDraftTags(draftTag)
              }
            }}
            placeholder={props.placeholder ?? DEFAULT_TAGS_PLACEHOLDER}
            className="flex-1"
          />
          <StudioButton
            variant="secondary"
            size="md"
            icon={Plus}
            onClick={() => commitDraftTags(draftTag)}
          >
            添加
          </StudioButton>
        </div>
      ) : null}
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
        <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">暂无键值对条目</div>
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
                aria-label={`删除 ${entryKey}`}
                onClick={() => removeKeyValueEntry(entryKey)}
              />
            ) : (
              <span />
            )}
          </div>
        ))
      )}

      {!props.isDisabled ? (
        <div className={`${KV_ROW_GRID_CLASS} bg-[var(--studio-surface-subtle)]`}>
          <StudioInput
            type="text"
            size="sm"
            isMono
            value={draftKey}
            onChange={(event) => setDraftKey(event.target.value)}
            placeholder="键名"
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
            placeholder={props.isSecret ? '密钥值' : '值'}
          />
          <StudioButton variant="secondary" size="sm" icon={Plus} onClick={appendKeyValueEntry}>
            新增
          </StudioButton>
        </div>
      ) : null}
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
  const result: Record<string, unknown> = {}
  const properties = objectSchema.properties ?? {}
  for (const [key, rawNode] of Object.entries(properties)) {
    const node = unwrapEffectiveSchema(rawNode)
    if (node.default !== undefined) {
      result[key] = node.default
    } else if (node.type === 'boolean') {
      result[key] = false
    } else if (node.type === 'string') {
      result[key] = Array.isArray(node.enum) && node.enum.length > 0 ? node.enum[0] : ''
    } else if (node.type === 'array') {
      result[key] = []
    }
  }
  return result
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
  return `条目 #${String(entryIndex + 1)}`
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
        {!props.isDisabled ? (
          <div className="flex items-center gap-1">
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={ArrowUp}
              disabled={props.isFirst}
              aria-label="上移"
              onClick={props.onMoveUp}
            />
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={ArrowDown}
              disabled={props.isLast}
              aria-label="下移"
              onClick={props.onMoveDown}
            />
            <StudioButton
              variant="danger-ghost"
              size="xs"
              isIconOnly
              icon={Trash2}
              aria-label="删除条目"
              onClick={props.onDelete}
            />
          </div>
        ) : null}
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
        <div className={OBJECT_LIST_EMPTY_CLASS}>暂无条目，点击下方按钮新增。</div>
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

      {!props.isDisabled ? (
        <StudioButton variant="secondary" size="sm" icon={Plus} onClick={addEntry}>
          新增条目
        </StudioButton>
      ) : null}
    </div>
  )
}
