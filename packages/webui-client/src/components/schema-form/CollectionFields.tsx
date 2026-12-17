import type { ControlPlaneProjectedConfigSchema } from '@elysia-ai/webui/contracts'
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react'
import { type JSX, useState } from 'react'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  type JsonSchemaNode,
  resolveObjectFields,
  type SchemaFormNotifyFn,
  unwrapEffectiveSchema,
} from './schema-types.ts'

const MAX_TAG_LENGTH = 256

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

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
      .split(/[\n,]/)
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
    <div
      data-schema-widget="tags"
      className="p-2 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] space-y-2"
    >
      {props.value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {props.value.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-xs studio-mono rounded bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]"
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
          <input
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ',') {
                event.preventDefault()
                commitTokens(draft)
              }
            }}
            placeholder={props.placeholder ?? '输入条目后按回车添加（支持逗号分隔）'}
            className="flex-1 h-7 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
          />
          <button
            type="button"
            onClick={() => commitTokens(draft)}
            className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>添加</span>
          </button>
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
    ([k, v]) => [k, v === undefined ? '' : String(v)] as const,
  )

  const updateKey = (oldKey: string, nextKey: string, val: string): void => {
    const updated: Record<string, string> = {}
    for (const [k, v] of entries) {
      if (k === oldKey) {
        if (nextKey.length > 0) updated[nextKey] = val
      } else {
        updated[k] = v
      }
    }
    props.onChange(updated)
  }

  const removeKey = (targetKey: string): void => {
    const updated: Record<string, string> = {}
    for (const [k, v] of entries) {
      if (k !== targetKey) updated[k] = v
    }
    props.onChange(updated)
  }

  const appendPair = (): void => {
    const trimmedKey = newKey.trim()
    if (trimmedKey.length === 0) return
    const updated: Record<string, string> = {}
    for (const [k, v] of entries) updated[k] = v
    updated[trimmedKey] = newValue
    props.onChange(updated)
    setNewKey('')
    setNewValue('')
  }

  return (
    <div
      data-schema-widget="kv-table"
      className="rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] divide-y divide-[var(--studio-hairline)]"
    >
      {entries.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--studio-ink-muted)]">暂无键值对条目</div>
      ) : (
        entries.map(([key, val]) => (
          <div key={key} className="grid grid-cols-[1fr_1.4fr_auto] gap-2 p-2 items-center">
            <input
              type="text"
              disabled={props.isDisabled}
              value={key}
              onChange={(event) => updateKey(key, event.target.value, val)}
              className="h-7 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)] disabled:opacity-50"
            />
            <input
              type={props.isSecret ? 'password' : 'text'}
              disabled={props.isDisabled}
              value={val}
              onChange={(event) => updateKey(key, key, event.target.value)}
              className="h-7 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[var(--studio-ink-primary)] disabled:opacity-50"
            />
            {!props.isDisabled ? (
              <button
                type="button"
                aria-label={`删除 ${key}`}
                onClick={() => removeKey(key)}
                className="p-1.5 text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            ) : (
              <span />
            )}
          </div>
        ))
      )}

      {!props.isDisabled ? (
        <div className="grid grid-cols-[1fr_1.4fr_auto] gap-2 p-2 items-center bg-[var(--studio-surface-subtle)]">
          <input
            type="text"
            value={newKey}
            onChange={(event) => setNewKey(event.target.value)}
            placeholder="键名（Key）"
            className="h-7 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)]"
          />
          <input
            type={props.isSecret ? 'password' : 'text'}
            value={newValue}
            onChange={(event) => setNewValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                appendPair()
              }
            }}
            placeholder={props.isSecret ? '值或密钥库引用' : '值（Value）'}
            className="h-7 px-2 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)]"
          />
          <button
            type="button"
            onClick={appendPair}
            className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>新增</span>
          </button>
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
  const props = objectSchema.properties ?? {}
  for (const [key, rawNode] of Object.entries(props)) {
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

/** Editable ordered list of nested objects (e.g. `models[]`, `servers[]`, `permissionLevels[]`). */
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

  const handleMove = (index: number, delta: -1 | 1): void => {
    const target = index + delta
    if (target < 0 || target >= normalizedItems.length) return
    const copy = [...normalizedItems]
    const current = copy[index]
    const swap = copy[target]
    if (current === undefined || swap === undefined) return
    copy[index] = swap
    copy[target] = current
    props.onChange(copy)
  }

  const handleDelete = (index: number): void => {
    props.onChange(normalizedItems.filter((_, idx) => idx !== index))
  }

  const handleAdd = (): void => {
    props.onChange([...normalizedItems, buildDefaultObjectFromSchema(resolvedItemSchema)])
  }

  return (
    <div data-schema-widget="object-list" className="space-y-2.5">
      {normalizedItems.length === 0 ? (
        <div className="px-3 py-3 text-xs text-[var(--studio-ink-muted)] rounded border border-dashed border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)]">
          暂无配置项，点击下方按钮新增。
        </div>
      ) : (
        normalizedItems.map((item, index) => {
          const headline =
            titleKey !== undefined && typeof item[titleKey] === 'string' && item[titleKey]
              ? String(item[titleKey])
              : `条目 #${String(index + 1)}`
          return (
            <div
              key={`${props.path.join('.')}-${String(index)}`}
              className="rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-[var(--studio-surface-subtle)] studio-hairline-b">
                <span className="text-xs font-medium text-[var(--studio-ink-primary)] truncate">
                  {headline}
                </span>
                {!props.isDisabled ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={index === 0}
                      aria-label="上移"
                      onClick={() => handleMove(index, -1)}
                      className="p-1 text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={index === normalizedItems.length - 1}
                      aria-label="下移"
                      onClick={() => handleMove(index, 1)}
                      className="p-1 text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="删除条目"
                      onClick={() => handleDelete(index)}
                      className="p-1 text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="p-3">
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
            </div>
          )
        })
      )}

      {!props.isDisabled ? (
        <button
          type="button"
          onClick={handleAdd}
          className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>新增条目</span>
        </button>
      ) : null}
    </div>
  )
}
