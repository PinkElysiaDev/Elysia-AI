import type {
  AgentUpdateMemoryInput,
  ControlPlaneAgentMemoryItem,
  ControlPlaneMemoryCategory,
  ControlPlaneMemoryNamespaceType,
  ControlPlaneMemoryVisibility,
} from '@elysia-ai/webui/contracts'
import * as Dialog from '@radix-ui/react-dialog'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Brain,
  ChevronLeft,
  ChevronRight,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react'
import { type JSX, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'

const MEMORY_PAGE_SIZE = 20
const DEFAULT_CONFIDENCE = 0.8
const MIN_CONFIDENCE = 0
const MAX_CONFIDENCE = 1
const CONFIDENCE_STEP = 0.05
const CONTENT_TEXTAREA_ROWS = 4

type ScopeFilterOption = 'all' | ControlPlaneMemoryNamespaceType
type CategoryFilterOption = 'all' | ControlPlaneMemoryCategory

const NAMESPACE_TABS: ReadonlyArray<{
  readonly id: ScopeFilterOption
  readonly label: string
  readonly placeholder: string
}> = [
  { id: 'all', label: '全部维度', placeholder: '按 namespaceId 筛选（可选）' },
  { id: 'global', label: '全局 (global)', placeholder: '*' },
  { id: 'guild', label: '服务器/群组 (guild)', placeholder: '例如 onebot:g_10086' },
  { id: 'channel', label: '频道 (channel)', placeholder: '例如 onebot:10086' },
  { id: 'user', label: '用户 (user)', placeholder: '例如 usr_01' },
]

const MEMORY_CATEGORIES: ReadonlyArray<{
  readonly id: ControlPlaneMemoryCategory
  readonly label: string
}> = [
  { id: 'fact', label: '事实 (fact)' },
  { id: 'preference', label: '偏好 (preference)' },
  { id: 'rule', label: '规则 (rule)' },
  { id: 'summary', label: '摘要 (summary)' },
  { id: 'episode', label: '事件 (episode)' },
]

interface MemoryDraftFormState {
  readonly id?: string
  readonly namespaceType: ControlPlaneMemoryNamespaceType
  readonly namespaceId: string
  readonly category: ControlPlaneMemoryCategory
  readonly title: string
  readonly content: string
  readonly visibility: ControlPlaneMemoryVisibility
  readonly confidence: number
}

/** Props accepted by `MemoryPage`. */
export interface MemoryPageProps {
  /** Strongly typed RPC client targeting `agent/listMemories` and `agent/updateMemory`. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Hides create, edit, and delete controls when authenticated as `observer`. */
  readonly isReadOnly?: boolean
}

function createInitialDraft(
  defaultScope: ScopeFilterOption,
  existing?: ControlPlaneAgentMemoryItem,
): MemoryDraftFormState {
  if (existing !== undefined) {
    return {
      id: existing.id,
      namespaceType: existing.namespaceType,
      namespaceId: existing.namespaceId,
      category: existing.category,
      title: existing.title,
      content: existing.content,
      visibility: existing.visibility,
      confidence: existing.confidence,
    }
  }
  const scopeType: ControlPlaneMemoryNamespaceType = defaultScope === 'all' ? 'user' : defaultScope
  return {
    namespaceType: scopeType,
    namespaceId: scopeType === 'global' ? '*' : '',
    category: 'fact',
    title: '',
    content: '',
    visibility: 'public',
    confidence: DEFAULT_CONFIDENCE,
  }
}

function resolveNamespacePlaceholder(scope: ControlPlaneMemoryNamespaceType): string {
  const tab = NAMESPACE_TABS.find((item) => item.id === scope)
  return tab?.placeholder ?? ''
}

function buildUpdateMemoryPayload(draft: MemoryDraftFormState): AgentUpdateMemoryInput {
  const clampedConfidence = Math.min(MAX_CONFIDENCE, Math.max(MIN_CONFIDENCE, draft.confidence))
  return {
    ...(draft.id !== undefined ? { id: draft.id } : {}),
    namespaceType: draft.namespaceType,
    namespaceId: draft.namespaceId.trim(),
    category: draft.category,
    title: draft.title.trim(),
    content: draft.content.trim(),
    visibility: draft.visibility,
    confidence: clampedConfidence,
  }
}

function MemoryFilterToolbar(props: {
  readonly scopeFilter: ScopeFilterOption
  readonly namespaceIdFilter: string
  readonly categoryFilter: CategoryFilterOption
  readonly allowPrivate: boolean
  readonly isReadOnly: boolean
  readonly isFetching: boolean
  readonly onScopeChange: (scope: ScopeFilterOption) => void
  readonly onNamespaceIdChange: (value: string) => void
  readonly onCategoryChange: (category: CategoryFilterOption) => void
  readonly onAllowPrivateChange: (allow: boolean) => void
  readonly onRefresh: () => void
  readonly onCreateNew: () => void
}): JSX.Element {
  const activeTab = NAMESPACE_TABS.find((tab) => tab.id === props.scopeFilter) ?? NAMESPACE_TABS[0]

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="四维记忆维度切换" className="flex flex-wrap gap-1.5">
          {NAMESPACE_TABS.map((tab) => (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={props.scopeFilter === tab.id}
              onClick={() => props.onScopeChange(tab.id)}
              className={`px-2.5 py-1 text-xs rounded border cursor-pointer ${
                props.scopeFilter === tab.id
                  ? 'border-[var(--studio-accent)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
                  : 'border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={props.isFetching}
            onClick={props.onRefresh}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </button>
          {!props.isReadOnly && (
            <button
              type="button"
              data-testid="memory-create-button"
              onClick={props.onCreateNew}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded bg-[var(--studio-accent)] text-white cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              新建记忆
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <input
          type="text"
          aria-label="按命名空间 ID 筛选"
          value={props.namespaceIdFilter}
          onChange={(event) => props.onNamespaceIdChange(event.target.value)}
          placeholder={activeTab?.placeholder ?? 'namespaceId'}
          className="w-56 px-2.5 py-1.5 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] outline-none focus:border-[var(--studio-accent)]"
        />
        <select
          aria-label="按记忆分类筛选"
          value={props.categoryFilter}
          onChange={(event) => props.onCategoryChange(event.target.value as CategoryFilterOption)}
          className="px-2.5 py-1.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
        >
          <option value="all">全部分类</option>
          {MEMORY_CATEGORIES.map((category) => (
            <option key={category.id} value={category.id}>
              {category.label}
            </option>
          ))}
        </select>
        <label className="inline-flex items-center gap-1.5 text-xs text-[var(--studio-ink-secondary)] cursor-pointer">
          <input
            type="checkbox"
            aria-label="包含私密记忆"
            checked={props.allowPrivate}
            onChange={(event) => props.onAllowPrivateChange(event.target.checked)}
          />
          包含私密记忆 (private)
        </label>
      </div>
    </div>
  )
}

function MemoryEditorModal(props: {
  readonly draft: MemoryDraftFormState | null
  readonly isPending: boolean
  readonly errorMessage: string | null
  readonly onChange: (next: MemoryDraftFormState) => void
  readonly onClose: () => void
  readonly onSubmit: () => void
}): JSX.Element | null {
  const { draft } = props
  if (draft === null) return null

  const isEditing = draft.id !== undefined
  const isValid =
    draft.namespaceId.trim().length > 0 &&
    draft.title.trim().length > 0 &&
    draft.content.trim().length > 0

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !props.isPending) props.onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px]" />
        <Dialog.Content
          data-testid="memory-editor-dialog"
          className="fixed left-1/2 top-1/2 z-50 w-full max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] p-5 shadow-xl space-y-3"
        >
          <div className="flex items-center justify-between">
            <Dialog.Title className="text-sm font-semibold">
              {isEditing ? '编辑长期记忆' : '新建长期记忆'}
            </Dialog.Title>
            <button
              type="button"
              aria-label="关闭编辑弹窗"
              onClick={props.onClose}
              className="p-1 rounded text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {props.errorMessage && (
            <div
              role="alert"
              className="px-2.5 py-1.5 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs"
            >
              保存失败：{props.errorMessage}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <label className="space-y-1">
              <span className="text-[var(--studio-ink-secondary)]">维度 (namespaceType)</span>
              <select
                aria-label="记忆维度"
                value={draft.namespaceType}
                onChange={(event) => {
                  const nextType = event.target.value as ControlPlaneMemoryNamespaceType
                  props.onChange({
                    ...draft,
                    namespaceType: nextType,
                    namespaceId: nextType === 'global' ? '*' : draft.namespaceId,
                  })
                }}
                className="w-full px-2 py-1.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
              >
                <option value="global">global</option>
                <option value="guild">guild</option>
                <option value="channel">channel</option>
                <option value="user">user</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[var(--studio-ink-secondary)]">命名空间 ID</span>
              <input
                type="text"
                aria-label="记忆命名空间 ID"
                value={draft.namespaceId}
                placeholder={resolveNamespacePlaceholder(draft.namespaceType)}
                onChange={(event) => props.onChange({ ...draft, namespaceId: event.target.value })}
                className="w-full px-2 py-1.5 studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[var(--studio-ink-secondary)]">分类 (category)</span>
              <select
                aria-label="记忆分类"
                value={draft.category}
                onChange={(event) =>
                  props.onChange({
                    ...draft,
                    category: event.target.value as ControlPlaneMemoryCategory,
                  })
                }
                className="w-full px-2 py-1.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
              >
                {MEMORY_CATEGORIES.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[var(--studio-ink-secondary)]">可见性 (visibility)</span>
              <select
                aria-label="记忆可见性"
                value={draft.visibility}
                onChange={(event) =>
                  props.onChange({
                    ...draft,
                    visibility: event.target.value as ControlPlaneMemoryVisibility,
                  })
                }
                className="w-full px-2 py-1.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
              >
                <option value="public">公开 (public)</option>
                <option value="private">私密 (private)</option>
              </select>
            </label>
          </div>

          <label className="block space-y-1 text-xs">
            <span className="text-[var(--studio-ink-secondary)]">标题</span>
            <input
              type="text"
              aria-label="记忆标题"
              value={draft.title}
              onChange={(event) => props.onChange({ ...draft, title: event.target.value })}
              placeholder="简短摘要标题"
              className="w-full px-2.5 py-1.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-[var(--studio-ink-secondary)]">内容</span>
            <textarea
              aria-label="记忆正文"
              rows={CONTENT_TEXTAREA_ROWS}
              value={draft.content}
              onChange={(event) => props.onChange({ ...draft, content: event.target.value })}
              placeholder="输入结构化记忆事实、偏好或规则..."
              className="w-full px-2.5 py-1.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] resize-y"
            />
          </label>
          <label className="block space-y-1 text-xs">
            <span className="text-[var(--studio-ink-secondary)]">
              置信度 ({draft.confidence.toFixed(2)})
            </span>
            <input
              type="number"
              aria-label="记忆置信度"
              min={MIN_CONFIDENCE}
              max={MAX_CONFIDENCE}
              step={CONFIDENCE_STEP}
              value={draft.confidence}
              onChange={(event) =>
                props.onChange({
                  ...draft,
                  confidence: Number.isFinite(Number(event.target.value))
                    ? Number(event.target.value)
                    : DEFAULT_CONFIDENCE,
                })
              }
              className="w-28 px-2 py-1 studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-canvas)]"
            />
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={props.isPending}
              onClick={props.onClose}
              className="px-3 py-1.5 text-xs rounded border border-[var(--studio-hairline)] cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="memory-save-button"
              disabled={!isValid || props.isPending}
              onClick={props.onSubmit}
              className="px-3 py-1.5 text-xs font-medium rounded bg-[var(--studio-accent)] text-white disabled:opacity-45 cursor-pointer"
            >
              {props.isPending ? '保存中…' : '保存记忆'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function MemoryCardList(props: {
  readonly items: readonly ControlPlaneAgentMemoryItem[]
  readonly isReadOnly: boolean
  readonly onEdit: (item: ControlPlaneAgentMemoryItem) => void
  readonly onRequestDelete: (item: ControlPlaneAgentMemoryItem) => void
}): JSX.Element {
  if (props.items.length === 0) {
    return (
      <div className="py-12 text-center text-xs text-[var(--studio-ink-muted)] border border-dashed border-[var(--studio-hairline)] rounded">
        当前筛选条件下暂无长期记忆条目。
      </div>
    )
  }

  return (
    <div className="space-y-2.5">
      {props.items.map((item) => (
        <article
          key={item.id}
          data-testid={`memory-card-${item.id}`}
          className="p-3.5 rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] space-y-1.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="font-semibold text-[var(--studio-ink-primary)]">{item.title}</span>
                <span className="px-1.5 py-0.5 rounded bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] studio-mono text-[10px]">
                  {item.namespaceType}:{item.namespaceId}
                </span>
                <span className="px-1.5 py-0.5 rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)] studio-mono text-[10px]">
                  {item.category}
                </span>
                {item.visibility === 'private' && (
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] text-[10px]">
                    <Lock className="w-2.5 h-2.5" />
                    private
                  </span>
                )}
              </div>
              <p className="text-xs whitespace-pre-wrap text-[var(--studio-ink-secondary)]">
                {item.content}
              </p>
            </div>
            {!props.isReadOnly && (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  aria-label={`编辑记忆 ${item.title}`}
                  onClick={() => props.onEdit(item)}
                  className="p-1.5 rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`删除记忆 ${item.title}`}
                  onClick={() => props.onRequestDelete(item)}
                  className="p-1.5 rounded border border-[var(--studio-danger-border)] text-[var(--studio-danger)] hover:bg-[var(--studio-danger-soft)] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] studio-mono text-[var(--studio-ink-muted)]">
            <span>id={item.id}</span>
            <span>confidence={item.confidence.toFixed(2)}</span>
            {item.sourceSessionId && <span>session={item.sourceSessionId}</span>}
          </div>
        </article>
      ))}
    </div>
  )
}

/**
 * View 5: Four-Dimension Long-Term Memory Browser (`global` / `guild` / `channel` / `user`)
 * wired to `agent/listMemories` and `agent/updateMemory`, with category/privacy filters,
 * pagination, read-only observer guard, confirmed deletion, and 503 Agent-offline banner.
 *
 * @param props - Strongly typed RPC client and read-only role flag.
 * @returns Interactive four-dimension Memory Browser workspace.
 */
export function MemoryPage(props: MemoryPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const queryClient = useQueryClient()
  const [scopeFilter, setScopeFilter] = useState<ScopeFilterOption>('all')
  const [namespaceIdFilter, setNamespaceIdFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilterOption>('all')
  const [allowPrivate, setAllowPrivate] = useState(true)
  const [pageIndex, setPageIndex] = useState(0)
  const [editingDraft, setEditingDraft] = useState<MemoryDraftFormState | null>(null)
  const [pendingDeleteItem, setPendingDeleteItem] = useState<ControlPlaneAgentMemoryItem | null>(
    null,
  )

  const trimmedNamespaceId = namespaceIdFilter.trim()
  const queryPayload = {
    ...(scopeFilter !== 'all' ? { namespaceType: scopeFilter } : {}),
    ...(trimmedNamespaceId.length > 0 ? { namespaceId: trimmedNamespaceId } : {}),
    ...(categoryFilter !== 'all' ? { category: categoryFilter } : {}),
    allowPrivate,
    limit: MEMORY_PAGE_SIZE,
    offset: pageIndex * MEMORY_PAGE_SIZE,
  }

  const memoriesQuery = useQuery({
    queryKey: [...STUDIO_QUERY_KEYS.agentMemories, queryPayload],
    queryFn: ({ signal }) => rpcClient.call('agent/listMemories', queryPayload, signal),
    retry: false,
  })

  const saveMutation = useMutation({
    mutationFn: (payload: AgentUpdateMemoryInput) => rpcClient.call('agent/updateMemory', payload),
    onSuccess: () => {
      setEditingDraft(null)
      setPendingDeleteItem(null)
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentMemories })
    },
  })

  const items = memoriesQuery.data?.items ?? []
  const isAgentOffline = isServiceUnavailableError(memoriesQuery.error)
  const hasNextPage = items.length >= MEMORY_PAGE_SIZE

  return (
    <div className="p-5 max-w-5xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Brain className="w-4 h-4 text-[var(--studio-accent)]" />
          <h2 className="text-sm font-semibold">四维长期记忆浏览器</h2>
          {isReadOnly && (
            <span className="px-2 py-0.5 text-[11px] rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-muted)]">
              只读观察者模式
            </span>
          )}
        </div>
        <span className="text-xs studio-mono text-[var(--studio-ink-muted)]">
          第 {pageIndex + 1} 页 · {items.length} 条
        </span>
      </div>

      <MemoryFilterToolbar
        scopeFilter={scopeFilter}
        namespaceIdFilter={namespaceIdFilter}
        categoryFilter={categoryFilter}
        allowPrivate={allowPrivate}
        isReadOnly={isReadOnly}
        isFetching={memoriesQuery.isFetching}
        onScopeChange={(nextScope) => {
          setScopeFilter(nextScope)
          setPageIndex(0)
        }}
        onNamespaceIdChange={(nextId) => {
          setNamespaceIdFilter(nextId)
          setPageIndex(0)
        }}
        onCategoryChange={(nextCategory) => {
          setCategoryFilter(nextCategory)
          setPageIndex(0)
        }}
        onAllowPrivateChange={(nextAllow) => {
          setAllowPrivate(nextAllow)
          setPageIndex(0)
        }}
        onRefresh={() => void memoriesQuery.refetch()}
        onCreateNew={() => setEditingDraft(createInitialDraft(scopeFilter))}
      />

      {isAgentOffline && (
        <div
          role="alert"
          data-testid="memory-agent-offline-banner"
          className="flex items-center gap-2 px-3 py-2 rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] text-xs"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>Agent 长期记忆服务当前离线 (503)，控制平面保持在线，恢复后可点击刷新。</span>
        </div>
      )}

      {!isAgentOffline && memoriesQuery.error instanceof Error && (
        <div
          role="alert"
          className="px-3 py-2 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs"
        >
          加载记忆失败：{memoriesQuery.error.message}
        </div>
      )}

      {!isAgentOffline && (
        <MemoryCardList
          items={items}
          isReadOnly={isReadOnly}
          onEdit={(item) => setEditingDraft(createInitialDraft(scopeFilter, item))}
          onRequestDelete={(item) => setPendingDeleteItem(item)}
        />
      )}

      <div className="flex items-center justify-between pt-2 text-xs">
        <button
          type="button"
          disabled={pageIndex === 0}
          onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--studio-hairline)] disabled:opacity-45 cursor-pointer"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
          上一页
        </button>
        <span className="studio-mono text-[var(--studio-ink-muted)]">Page {pageIndex + 1}</span>
        <button
          type="button"
          disabled={!hasNextPage}
          onClick={() => setPageIndex((prev) => prev + 1)}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--studio-hairline)] disabled:opacity-45 cursor-pointer"
        >
          下一页
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      <MemoryEditorModal
        draft={editingDraft}
        isPending={saveMutation.isPending}
        errorMessage={saveMutation.error instanceof Error ? saveMutation.error.message : null}
        onChange={setEditingDraft}
        onClose={() => setEditingDraft(null)}
        onSubmit={() => {
          if (editingDraft !== null) {
            saveMutation.mutate(buildUpdateMemoryPayload(editingDraft))
          }
        }}
      />

      <ConfirmDialog
        isOpen={pendingDeleteItem !== null}
        title="确认删除长期记忆"
        description={
          pendingDeleteItem !== null
            ? `确定要永久删除记忆「${pendingDeleteItem.title}」（${pendingDeleteItem.namespaceType}:${pendingDeleteItem.namespaceId}）吗？此操作不可撤销。`
            : ''
        }
        confirmLabel="确认删除"
        tone="danger"
        isPending={saveMutation.isPending}
        onCancel={() => setPendingDeleteItem(null)}
        onConfirm={() => {
          if (pendingDeleteItem !== null) {
            saveMutation.mutate({ id: pendingDeleteItem.id, delete: true })
          }
        }}
      />
    </div>
  )
}
