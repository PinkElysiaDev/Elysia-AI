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

/** Editable string tag chips widget for `string[]` config fields. */
export function TagsField(props: {
  readonly value: readonly string[]
  readonly onChange: (next: string[]) => void
  readonly placeholder?: string
  readonly isDisabled?: boolean
}): JSX.Element {
  const [draft, setDraft] = useState('')

  const commitTokens = (raw: string): void => {
    const parts = raw
      .split(TAG_SPLIT_PATTERN)
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && part.length <= MAX_TAG_LENGTH)
    if (parts.length === 0) return
    const merged = [...props.value]
    for (const part of parts) {
      if (!merged.includes(part)) merged.push(part)
    }
    props.onChange(merged)
    setDraft('')
  }

  return (
    <div data-schema-widget="tags" className="space-y-2">
      {props.value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {props.value.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-xs studio-mono rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]"
            >
              <span>{tag}</span>
              {!props.isDisabled ? (
                <button
                  type="button"
                  aria-label={`移除 ${tag}`}
                  onClick={() => props.onChange(props.value.filter((item) => item !== tag))}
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
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ',') {
                event.preventDefault()
                commitTokens(draft)
              }
            }}
            placeholder={props.placeholder ?? '输入条目后按回车添加（支持逗号分隔）'}
            className="flex-1"
          />
          <StudioButton
            variant="secondary"
            size="xs"
            icon={Plus}
            onClick={() => commitTokens(draft)}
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
  const [newKey, setNewKey] = useState('')
  const [newValue, setNewValue] = useState('')

  const entries: readonly (readonly [string, string])[] = Object.entries(props.value).map(
    ([entryKey, rawValue]) => [entryKey, rawValue === undefined ? '' : String(rawValue)] as const,
  )

  const updateEntry = (oldKey: string, nextKey: string, nextValue: string): void => {
    const updated: Record<string, string> = {}
    for (const [entryKey, entryValue] of entries) {
      if (entryKey === oldKey) {
        if (nextKey.length > 0) updated[nextKey] = nextValue
      } else {
        updated[entryKey] = entryValue
      }
    }
    props.onChange(updated)
  }

  const removeKey = (targetKey: string): void => {
    const updated: Record<string, string> = {}
    for (const [entryKey, entryValue] of entries) {
      if (entryKey !== targetKey) updated[entryKey] = entryValue
    }
    props.onChange(updated)
  }

  const appendPair = (): void => {
    const trimmedKey = newKey.trim()
    if (trimmedKey.length === 0) return
    const updated: Record<string, string> = {}
    for (const [entryKey, entryValue] of entries) updated[entryKey] = entryValue
    updated[trimmedKey] = newValue
    props.onChange(updated)
    setNewKey('')
    setNewValue('')
  }

  return (
    <div
      data-schema-widget="kv-table"
      className="rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] divide-y divide-[var(--studio-hairline)] overflow-hidden"
    >
      {entries.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">暂无键值对条目</div>
      ) : (
        entries.map(([entryKey, entryValue]) => (
          <div key={entryKey} className="grid grid-cols-[1fr_1.4fr_auto] gap-2 p-2 items-center">
            <StudioInput
              type="text"
              isMono
              disabled={props.isDisabled}
              value={entryKey}
              onChange={(event) => updateEntry(entryKey, event.target.value, entryValue)}
              className="!h-7"
            />
            <StudioInput
              type={props.isSecret ? 'password' : 'text'}
              isMono
              disabled={props.isDisabled}
              value={entryValue}
              onChange={(event) => updateEntry(entryKey, entryKey, event.target.value)}
              className="!h-7"
            />
            {!props.isDisabled ? (
              <StudioButton
                variant="danger-ghost"
                size="xs"
                isIconOnly
                icon={Trash2}
                aria-label={`删除 ${entryKey}`}
                onClick={() => removeKey(entryKey)}
              />
            ) : (
              <span />
            )}
          </div>
        ))
      )}

      {!props.isDisabled ? (
        <div className="grid grid-cols-[1fr_1.4fr_auto] gap-2 p-2 items-center bg-[var(--studio-surface-subtle)]">
          <StudioInput
            type="text"
            isMono
            value={newKey}
            onChange={(event) => setNewKey(event.target.value)}
            placeholder="键名"
            className="!h-7"
          />
          <StudioInput
            type={props.isSecret ? 'password' : 'text'}
            isMono
            value={newValue}
            onChange={(event) => setNewValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                appendPair()
              }
            }}
            placeholder={props.isSecret ? '密钥值' : '值'}
            className="!h-7"
          />
          <StudioButton variant="secondary" size="xs" icon={Plus} onClick={appendPair}>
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
  const normalizedItems = props.items.map((item) => (isPlainRecord(item) ? item : {}))
  const resolvedItemSchema = unwrapEffectiveSchema(props.itemSchema)
  const previewFields = resolveObjectFields(resolvedItemSchema, [], props.projectedSchema)
  const titleKey = previewFields[0]?.key

  const nextUidRef = useRef(0)
  const itemKeysRef = useRef<string[]>([])
  const allocateItemKey = (): string => {
    nextUidRef.current += 1
    return `${ITEM_KEY_PREFIX}${String(nextUidRef.current)}`
  }
  while (itemKeysRef.current.length < normalizedItems.length) {
    itemKeysRef.current.push(allocateItemKey())
  }
  if (itemKeysRef.current.length > normalizedItems.length) {
    itemKeysRef.current = itemKeysRef.current.slice(0, normalizedItems.length)
  }

  const moveItem = (index: number, delta: -1 | 1): void => {
    const target = index + delta
    if (target < 0 || target >= normalizedItems.length) return
    const copy = [...normalizedItems]
    const current = copy[index]
    const swap = copy[target]
    const currentKey = itemKeysRef.current[index]
    const swapKey = itemKeysRef.current[target]
    if (
      current === undefined ||
      swap === undefined ||
      currentKey === undefined ||
      swapKey === undefined
    ) {
      return
    }
    copy[index] = swap
    copy[target] = current
    itemKeysRef.current[index] = swapKey
    itemKeysRef.current[target] = currentKey
    props.onChange(copy)
  }

  const deleteItem = (index: number): void => {
    itemKeysRef.current.splice(index, 1)
    props.onChange(normalizedItems.filter((_, itemIndex) => itemIndex !== index))
  }

  const addItem = (): void => {
    itemKeysRef.current.push(allocateItemKey())
    props.onChange([...normalizedItems, buildDefaultObjectFromSchema(resolvedItemSchema)])
  }

  return (
    <div data-schema-widget="object-list" className="space-y-3">
      {normalizedItems.length === 0 ? (
        <div className="px-3 py-3 text-xs text-[var(--studio-ink-muted)] rounded-[var(--studio-radius-sm)] border border-dashed border-[var(--studio-hairline-strong)]">
          暂无条目，点击下方按钮新增。
        </div>
      ) : (
        <div className="divide-y divide-[var(--studio-hairline)] studio-hairline-t studio-hairline-b">
          {normalizedItems.map((item, index) => {
            const stableKey = itemKeysRef.current[index] as string
            const rawHeadline = titleKey !== undefined ? item[titleKey] : undefined
            const headline =
              typeof rawHeadline === 'string' && rawHeadline.length > 0
                ? rawHeadline
                : `条目 #${String(index + 1)}`
            return (
              <div key={stableKey} data-item-key={stableKey} className="py-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--studio-ink-primary)] truncate">
                    {headline}
                  </span>
                  {!props.isDisabled ? (
                    <div className="flex items-center gap-1">
                      <StudioButton
                        variant="ghost"
                        size="xs"
                        isIconOnly
                        icon={ArrowUp}
                        disabled={index === 0}
                        aria-label="上移"
                        onClick={() => moveItem(index, -1)}
                      />
                      <StudioButton
                        variant="ghost"
                        size="xs"
                        isIconOnly
                        icon={ArrowDown}
                        disabled={index === normalizedItems.length - 1}
                        aria-label="下移"
                        onClick={() => moveItem(index, 1)}
                      />
                      <StudioButton
                        variant="danger-ghost"
                        size="xs"
                        isIconOnly
                        icon={Trash2}
                        aria-label="删除条目"
                        onClick={() => deleteItem(index)}
                      />
                    </div>
                  ) : null}
                </div>
                {props.renderItemFields({
                  itemSchema: resolvedItemSchema,
                  itemValue: item,
                  onItemChange: (nextItem) => {
                    const updated = [...normalizedItems]
                    updated[index] = nextItem
                    props.onChange(updated)
                  },
                  itemPath: [...props.path, String(index)],
                  projectedSchema: props.projectedSchema,
                  rpcClient: props.rpcClient,
                  entryId: props.entryId,
                  isDisabled: props.isDisabled,
                  onNotify: props.onNotify,
                })}
              </div>
            )
          })}
        </div>
      )}

      {!props.isDisabled ? (
        <StudioButton variant="secondary" size="sm" icon={Plus} onClick={addItem}>
          新增条目
        </StudioButton>
      ) : null}
    </div>
  )
}
