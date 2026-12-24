import type {
  AgentUpdateMemoryInput,
  ControlPlaneAgentMemoryItem,
  ControlPlaneMemoryCategory,
  ControlPlaneMemoryNamespaceType,
  ControlPlaneMemoryVisibility,
} from '@elysia-ai/webui/contracts'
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
} from 'lucide-react'
import { motion } from 'motion/react'
import { type JSX, useId, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import {
  StudioBadge,
  StudioButton,
  StudioCheckbox,
  StudioInput,
  StudioModal,
  StudioSectionCard,
  StudioSelect,
  type StudioTabItem,
  StudioTabStrip,
  useStudioToast,
} from '../components/ui/index.ts'
import { buildLabeledOptions, STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import { TAB_PANE_VARIANTS } from '../lib/motion.ts'
import {
  type ControlPlaneRpcClient,
  isServiceUnavailableError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'

const MEMORY_PAGE_SIZE = 20
const INITIAL_PAGE_INDEX = 0
const GLOBAL_NAMESPACE_ID = '*'
const MEMORY_NAMESPACE_TABS_LAYOUT_ID = 'memory-namespace-tabs'
const DEFAULT_NEW_MEMORY_SCOPE: ControlPlaneMemoryNamespaceType = 'user'
const DEFAULT_MEMORY_CATEGORY: ControlPlaneMemoryCategory = 'fact'
const DEFAULT_MEMORY_VISIBILITY: ControlPlaneMemoryVisibility = 'public'
const DEFAULT_CONFIDENCE = 0.8
const MIN_CONFIDENCE = 0
const MAX_CONFIDENCE = 1
const CONFIDENCE_STEP = 0.05
const CONTENT_TEXTAREA_ROWS = 4
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000
const PERCENT_MULTIPLIER = 100
const MEMORY_ALERT_BASE_CLASS = 'px-3 py-2 rounded-[var(--studio-radius-sm)] border text-xs'
const MEMORY_BADGE_BASE_CLASS = 'px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] text-[10px]'

type ScopeFilterOption = 'all' | ControlPlaneMemoryNamespaceType
type CategoryFilterOption = 'all' | ControlPlaneMemoryCategory

const NAMESPACE_LABEL_BY_TYPE: Readonly<Record<ControlPlaneMemoryNamespaceType, string>> = {
  global: '全局',
  guild: '群组',
  channel: '频道',
  user: '用户',
}

const NAMESPACE_OPTIONS = buildLabeledOptions(NAMESPACE_LABEL_BY_TYPE)

const NAMESPACE_PLACEHOLDER_BY_TYPE: Readonly<Record<ScopeFilterOption, string>> = {
  all: '按范围标识筛选（可选）',
  global: GLOBAL_NAMESPACE_ID,
  guild: '例如 onebot:g_10086',
  channel: '例如 onebot:10086',
  user: '例如 usr_01',
}

const NAMESPACE_TAB_ITEMS: readonly StudioTabItem[] = [
  { id: 'all', label: '全部维度' },
  ...NAMESPACE_OPTIONS.map((option) => ({
    id: option.value,
    label: option.label,
  })),
]

const CATEGORY_LABEL_BY_ID: Readonly<Record<ControlPlaneMemoryCategory, string>> = {
  fact: '事实',
  preference: '偏好',
  rule: '规则',
  summary: '摘要',
  episode: '事件',
}

const MEMORY_CATEGORY_OPTIONS = buildLabeledOptions(CATEGORY_LABEL_BY_ID)

const VISIBILITY_OPTIONS: readonly {
  readonly value: ControlPlaneMemoryVisibility
  readonly label: string
}[] = [
  { value: 'public', label: '公开' },
  { value: 'private', label: '私密' },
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
  const scopeType: ControlPlaneMemoryNamespaceType =
    defaultScope === 'all' ? DEFAULT_NEW_MEMORY_SCOPE : defaultScope
  return {
    namespaceType: scopeType,
    namespaceId: scopeType === 'global' ? GLOBAL_NAMESPACE_ID : '',
    category: DEFAULT_MEMORY_CATEGORY,
    title: '',
    content: '',
    visibility: DEFAULT_MEMORY_VISIBILITY,
    confidence: DEFAULT_CONFIDENCE,
  }
}

function isValidMemoryDraft(draft: MemoryDraftFormState | null): boolean {
  return (
    draft !== null &&
    draft.namespaceId.trim().length > 0 &&
    draft.title.trim().length > 0 &&
    draft.content.trim().length > 0
  )
}

function buildMemoryTooltip(item: ControlPlaneAgentMemoryItem): string {
  return [
    `ID: ${item.id}`,
    item.sourceSessionId ? `来源会话: ${item.sourceSessionId}` : null,
    `更新于: ${new Date(item.updatedAt).toLocaleString()}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

function formatRelativeTime(timestampMs: number): string {
  const elapsedMs = Math.max(0, Date.now() - timestampMs)
  if (elapsedMs < MS_PER_MINUTE) return '刚刚'
  if (elapsedMs < MS_PER_HOUR) return `${String(Math.floor(elapsedMs / MS_PER_MINUTE))} 分钟前`
  if (elapsedMs < MS_PER_DAY) return `${String(Math.floor(elapsedMs / MS_PER_HOUR))} 小时前`
  return `${String(Math.floor(elapsedMs / MS_PER_DAY))} 天前`
}

function clampConfidence(confidence: number): number {
  return Math.min(MAX_CONFIDENCE, Math.max(MIN_CONFIDENCE, confidence))
}

function buildUpdateMemoryPayload(draft: MemoryDraftFormState): AgentUpdateMemoryInput {
  return {
    ...(draft.id !== undefined ? { id: draft.id } : {}),
    namespaceType: draft.namespaceType,
    namespaceId: draft.namespaceId.trim(),
    category: draft.category,
    title: draft.title.trim(),
    content: draft.content.trim(),
    visibility: draft.visibility,
    confidence: clampConfidence(draft.confidence),
  }
}

function MemoryFilterToolbar(props: {
  readonly scopeFilter: ScopeFilterOption
  readonly namespaceIdFilter: string
  readonly categoryFilter: CategoryFilterOption
  readonly shouldIncludePrivate: boolean
  readonly isReadOnly: boolean
  readonly isFetching: boolean
  readonly onScopeChange: (nextScope: ScopeFilterOption) => void
  readonly onNamespaceIdChange: (nextNamespaceId: string) => void
  readonly onCategoryChange: (nextCategory: CategoryFilterOption) => void
  readonly onIncludePrivateChange: (shouldInclude: boolean) => void
  readonly onRefresh: () => void
  readonly onCreateNew: () => void
}): JSX.Element {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StudioTabStrip
          items={NAMESPACE_TAB_ITEMS}
          activeId={props.scopeFilter}
          onSelect={(id) => props.onScopeChange(id as ScopeFilterOption)}
          layoutGroupId={MEMORY_NAMESPACE_TABS_LAYOUT_ID}
          ariaLabel="记忆归属维度切换"
        />
        <div className="flex items-center gap-2">
          <StudioButton
            variant="secondary"
            size="sm"
            icon={RefreshCw}
            disabled={props.isFetching}
            onClick={props.onRefresh}
          >
            刷新
          </StudioButton>
          {!props.isReadOnly && (
            <StudioButton
              variant="primary"
              size="sm"
              icon={Plus}
              data-testid="memory-create-button"
              onClick={props.onCreateNew}
            >
              新建记忆
            </StudioButton>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <StudioInput
          type="text"
          size="sm"
          isMono
          aria-label="按命名空间 ID 筛选"
          value={props.namespaceIdFilter}
          onChange={(event) => props.onNamespaceIdChange(event.target.value)}
          placeholder={NAMESPACE_PLACEHOLDER_BY_TYPE[props.scopeFilter]}
          className="w-56"
        />
        <StudioSelect
          aria-label="按记忆分类筛选"
          size="sm"
          value={props.categoryFilter}
          onChange={(event) => props.onCategoryChange(event.target.value as CategoryFilterOption)}
          wrapperClassName="w-auto min-w-[116px]"
        >
          <option value="all">全部分类</option>
          {MEMORY_CATEGORY_OPTIONS.map((category) => (
            <option key={category.value} value={category.value}>
              {category.label}
            </option>
          ))}
        </StudioSelect>
        <StudioCheckbox
          isChecked={props.shouldIncludePrivate}
          ariaLabel="包含私密记忆"
          label="包含私密记忆"
          onCheckedChange={props.onIncludePrivateChange}
        />
      </div>
    </div>
  )
}

function LabeledSelectField(props: {
  readonly label: string
  readonly ariaLabel: string
  readonly value: string
  readonly options: readonly { readonly value: string; readonly label: string }[]
  readonly onChange: (nextValue: string) => void
}): JSX.Element {
  const selectId = useId()
  return (
    <div className="space-y-1">
      <label htmlFor={selectId} className="block text-[var(--studio-ink-secondary)]">
        {props.label}
      </label>
      <StudioSelect
        id={selectId}
        aria-label={props.ariaLabel}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      >
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </StudioSelect>
    </div>
  )
}

function MemoryEditorMetaFields(props: {
  readonly draft: MemoryDraftFormState
  readonly onChange: (nextDraft: MemoryDraftFormState) => void
}): JSX.Element {
  const { draft, onChange } = props

  return (
    <div className="grid grid-cols-2 gap-2.5 text-xs">
      <LabeledSelectField
        label="归属范围"
        ariaLabel="记忆维度"
        value={draft.namespaceType}
        options={NAMESPACE_OPTIONS}
        onChange={(nextValue) => {
          const nextType = nextValue as ControlPlaneMemoryNamespaceType
          onChange({
            ...draft,
            namespaceType: nextType,
            namespaceId: nextType === 'global' ? GLOBAL_NAMESPACE_ID : draft.namespaceId,
          })
        }}
      />
      <label className="space-y-1">
        <span className="block text-[var(--studio-ink-secondary)]">范围标识</span>
        <input
          type="text"
          aria-label="记忆命名空间 ID"
          value={draft.namespaceId}
          placeholder={NAMESPACE_PLACEHOLDER_BY_TYPE[draft.namespaceType]}
          onChange={(event) => onChange({ ...draft, namespaceId: event.target.value })}
          className="studio-input studio-mono"
        />
      </label>
      <LabeledSelectField
        label="分类"
        ariaLabel="记忆分类"
        value={draft.category}
        options={MEMORY_CATEGORY_OPTIONS}
        onChange={(nextValue) =>
          onChange({ ...draft, category: nextValue as ControlPlaneMemoryCategory })
        }
      />
      <LabeledSelectField
        label="可见性"
        ariaLabel="记忆可见性"
        value={draft.visibility}
        options={VISIBILITY_OPTIONS}
        onChange={(nextValue) =>
          onChange({ ...draft, visibility: nextValue as ControlPlaneMemoryVisibility })
        }
      />
    </div>
  )
}

function MemoryEditorBodyFields(props: {
  readonly draft: MemoryDraftFormState
  readonly onChange: (nextDraft: MemoryDraftFormState) => void
}): JSX.Element {
  const { draft, onChange } = props
  return (
    <>
      <label className="block space-y-1 text-xs">
        <span className="text-[var(--studio-ink-secondary)]">标题</span>
        <input
          type="text"
          aria-label="记忆标题"
          value={draft.title}
          onChange={(event) => onChange({ ...draft, title: event.target.value })}
          placeholder="简短摘要标题"
          className="studio-input"
        />
      </label>
      <label className="block space-y-1 text-xs">
        <span className="text-[var(--studio-ink-secondary)]">内容</span>
        <textarea
          aria-label="记忆正文"
          rows={CONTENT_TEXTAREA_ROWS}
          value={draft.content}
          onChange={(event) => onChange({ ...draft, content: event.target.value })}
          placeholder="输入需要长期记住的事实、偏好或规则..."
          className="studio-input h-auto py-2 resize-y"
        />
      </label>
      <label className="block space-y-1 text-xs">
        <span className="text-[var(--studio-ink-secondary)]">
          可信度 ({Math.round(draft.confidence * PERCENT_MULTIPLIER)}%)
        </span>
        <input
          type="number"
          aria-label="记忆置信度"
          min={MIN_CONFIDENCE}
          max={MAX_CONFIDENCE}
          step={CONFIDENCE_STEP}
          value={draft.confidence}
          onChange={(event) => {
            const parsedConfidence = Number(event.target.value)
            onChange({
              ...draft,
              confidence: Number.isFinite(parsedConfidence) ? parsedConfidence : DEFAULT_CONFIDENCE,
            })
          }}
          className="studio-input studio-mono w-28"
        />
      </label>
    </>
  )
}

function MemoryEditorModal(props: {
  readonly draft: MemoryDraftFormState | null
  readonly isPending: boolean
  readonly errorMessage: string | null
  readonly onChange: (nextDraft: MemoryDraftFormState) => void
  readonly onClose: () => void
  readonly onSubmit: () => void
}): JSX.Element {
  const { draft } = props
  const isEditing = draft?.id !== undefined
  const isValid = isValidMemoryDraft(draft)

  return (
    <StudioModal
      isOpen={draft !== null}
      onClose={props.onClose}
      isDismissible={!props.isPending}
      size="md"
      icon={Brain}
      title={isEditing ? '编辑长期记忆' : '新建长期记忆'}
      testId="memory-editor-dialog"
      footer={
        <>
          <StudioButton
            variant="secondary"
            size="sm"
            disabled={props.isPending}
            onClick={props.onClose}
          >
            取消
          </StudioButton>
          <StudioButton
            variant="primary"
            size="sm"
            data-testid="memory-save-button"
            disabled={!isValid}
            isLoading={props.isPending}
            onClick={props.onSubmit}
          >
            {props.isPending ? '保存中…' : '保存记忆'}
          </StudioButton>
        </>
      }
    >
      {draft !== null && (
        <div className="space-y-3 pt-1">
          {props.errorMessage && (
            <div
              role="alert"
              className={`px-2.5 py-1.5 rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger} text-xs`}
            >
              保存失败：{props.errorMessage}
            </div>
          )}
          <MemoryEditorMetaFields draft={draft} onChange={props.onChange} />
          <MemoryEditorBodyFields draft={draft} onChange={props.onChange} />
        </div>
      )}
    </StudioModal>
  )
}

function ConfidenceMeter(props: {
  readonly confidence: number
  readonly tooltip: string
}): JSX.Element {
  const percent = Math.round(clampConfidence(props.confidence) * PERCENT_MULTIPLIER)
  return (
    <span className="inline-flex items-center gap-1.5" title={props.tooltip}>
      <span
        aria-hidden
        className="w-16 h-1.5 rounded-full bg-[var(--studio-surface-subtle)] overflow-hidden"
      >
        <span
          style={{ width: `${String(percent)}%` }}
          className="block h-full rounded-full bg-[var(--studio-accent)]"
        />
      </span>
      <span className="studio-mono text-[11px]">{percent}%</span>
    </span>
  )
}

function MemoryCard(props: {
  readonly item: ControlPlaneAgentMemoryItem
  readonly isReadOnly: boolean
  readonly onEdit: (item: ControlPlaneAgentMemoryItem) => void
  readonly onRequestDelete: (item: ControlPlaneAgentMemoryItem) => void
}): JSX.Element {
  const { item } = props
  const namespaceLabel = NAMESPACE_LABEL_BY_TYPE[item.namespaceType]
  const categoryLabel = CATEGORY_LABEL_BY_ID[item.category]
  const metadataTooltip = buildMemoryTooltip(item)

  return (
    <article data-testid={`memory-card-${item.id}`} className="studio-crystal p-3.5 space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="font-semibold text-[var(--studio-ink-primary)]">{item.title}</span>
            <span
              className={`${MEMORY_BADGE_BASE_CLASS} bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]`}
            >
              {namespaceLabel}
              {item.namespaceId !== GLOBAL_NAMESPACE_ID ? ` · ${item.namespaceId}` : ''}
            </span>
            <span
              className={`${MEMORY_BADGE_BASE_CLASS} border border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)]`}
            >
              {categoryLabel}
            </span>
            {item.visibility === 'private' && (
              <span
                className={`inline-flex items-center gap-0.5 ${MEMORY_BADGE_BASE_CLASS} border ${STUDIO_TONE_CLASSES.warn}`}
              >
                <Lock className="w-2.5 h-2.5" />
                私密
              </span>
            )}
          </div>
          <p className="text-xs whitespace-pre-wrap text-[var(--studio-ink-secondary)]">
            {item.content}
          </p>
        </div>
        {!props.isReadOnly && (
          <div className="flex items-center gap-1 shrink-0">
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={Pencil}
              aria-label={`编辑记忆 ${item.title}`}
              onClick={() => props.onEdit(item)}
            />
            <StudioButton
              variant="danger-ghost"
              size="xs"
              isIconOnly
              icon={Trash2}
              aria-label={`删除记忆 ${item.title}`}
              onClick={() => props.onRequestDelete(item)}
            />
          </div>
        )}
      </div>
      <div
        title={metadataTooltip}
        className="flex flex-wrap items-center justify-between gap-3 pt-1.5 studio-hairline-t text-[11px] text-[var(--studio-ink-muted)]"
      >
        <span>更新于 {formatRelativeTime(item.updatedAt)}</span>
        <ConfidenceMeter confidence={item.confidence} tooltip={metadataTooltip} />
      </div>
    </article>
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
      <div className="py-12 text-center text-xs text-[var(--studio-ink-muted)] border border-dashed border-[var(--studio-hairline)] rounded-[var(--studio-radius-md)]">
        当前筛选条件下暂无长期记忆条目。
      </div>
    )
  }

  return (
    <div className="space-y-2.5">
      {props.items.map((item) => (
        <MemoryCard
          key={item.id}
          item={item}
          isReadOnly={props.isReadOnly}
          onEdit={props.onEdit}
          onRequestDelete={props.onRequestDelete}
        />
      ))}
    </div>
  )
}

function MemoryPaginationBar(props: {
  readonly pageIndex: number
  readonly hasNextPage: boolean
  readonly isNextDisabled: boolean
  readonly isFetching: boolean
  readonly onPrevPage: () => void
  readonly onNextPage: () => void
}): JSX.Element {
  return (
    <div className="flex items-center justify-between pt-2 text-xs">
      <StudioButton
        variant="secondary"
        size="xs"
        icon={ChevronLeft}
        disabled={props.pageIndex === INITIAL_PAGE_INDEX || props.isFetching}
        onClick={props.onPrevPage}
      >
        上一页
      </StudioButton>
      <span className="text-[var(--studio-ink-muted)]">第 {props.pageIndex + 1} 页</span>
      <StudioButton
        variant="secondary"
        size="xs"
        disabled={!props.hasNextPage || props.isFetching || props.isNextDisabled}
        onClick={props.onNextPage}
      >
        下一页
        <ChevronRight className="w-3.5 h-3.5" />
      </StudioButton>
    </div>
  )
}

function MemoryListAlerts(props: {
  readonly isAgentOffline: boolean
  readonly queryError: unknown
}): JSX.Element | null {
  if (props.isAgentOffline) {
    return (
      <div
        role="alert"
        data-testid="memory-agent-offline-banner"
        className={`flex items-center gap-2 ${MEMORY_ALERT_BASE_CLASS} ${STUDIO_TONE_CLASSES.warn}`}
      >
        <AlertTriangle className="w-4 h-4 shrink-0" />
        <span>长期记忆服务当前不可用，恢复后可点击刷新重试。</span>
      </div>
    )
  }
  if (!(props.queryError instanceof Error)) return null
  return (
    <div role="alert" className={`${MEMORY_ALERT_BASE_CLASS} ${STUDIO_TONE_CLASSES.danger}`}>
      加载记忆失败：{props.queryError.message}
    </div>
  )
}

function useMemoryBrowserQueries(
  rpcClient: ControlPlaneRpcClient,
  queryPayload: {
    readonly namespaceType?: ControlPlaneMemoryNamespaceType
    readonly namespaceId?: string
    readonly category?: ControlPlaneMemoryCategory
    readonly allowPrivate: boolean
    readonly limit: number
    readonly offset: number
  },
  onMutationSettled: () => void,
) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()

  const memoriesQuery = useQuery({
    queryKey: [...STUDIO_QUERY_KEYS.agentMemories, queryPayload],
    queryFn: ({ signal }) => rpcClient.call('agent/listMemories', queryPayload, signal),
    retry: false,
  })

  const saveMutation = useMutation({
    mutationFn: (payload: AgentUpdateMemoryInput) => rpcClient.call('agent/updateMemory', payload),
    onSuccess: (mutationResult) => {
      onMutationSettled()
      toast({
        tone: 'success',
        message: mutationResult.isDeleted ? '已删除长期记忆' : '已保存长期记忆',
      })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentMemories })
    },
  })

  return { memoriesQuery, saveMutation }
}

/**
 * Four-Dimension Long-Term Memory Browser (`global` / `guild` / `channel` / `user`)
 * wired to `agent/listMemories` and `agent/updateMemory`, with category/privacy filters,
 * pagination, read-only observer guard, confirmed deletion, and service-offline banner.
 *
 * @param props - Strongly typed RPC client and read-only role flag.
 * @returns Interactive four-dimension Memory Browser workspace.
 */
export function MemoryPage(props: MemoryPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const [scopeFilter, setScopeFilter] = useState<ScopeFilterOption>('all')
  const [namespaceIdFilter, setNamespaceIdFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilterOption>('all')
  const [shouldIncludePrivate, setShouldIncludePrivate] = useState(true)
  const [pageIndex, setPageIndex] = useState(INITIAL_PAGE_INDEX)
  const [editingDraft, setEditingDraft] = useState<MemoryDraftFormState | null>(null)
  const [pendingDeleteItem, setPendingDeleteItem] = useState<ControlPlaneAgentMemoryItem | null>(
    null,
  )

  const trimmedNamespaceId = namespaceIdFilter.trim()
  const queryPayload = {
    ...(scopeFilter !== 'all' ? { namespaceType: scopeFilter } : {}),
    ...(trimmedNamespaceId.length > 0 ? { namespaceId: trimmedNamespaceId } : {}),
    ...(categoryFilter !== 'all' ? { category: categoryFilter } : {}),
    allowPrivate: shouldIncludePrivate,
    limit: MEMORY_PAGE_SIZE,
    offset: pageIndex * MEMORY_PAGE_SIZE,
  }

  const { memoriesQuery, saveMutation } = useMemoryBrowserQueries(rpcClient, queryPayload, () => {
    setEditingDraft(null)
    setPendingDeleteItem(null)
  })

  const updateFilterAndResetPage =
    <TValue,>(setter: (value: TValue) => void) =>
    (nextValue: TValue): void => {
      setter(nextValue)
      setPageIndex(INITIAL_PAGE_INDEX)
    }

  const items = memoriesQuery.data?.items ?? []
  const isAgentOffline = isServiceUnavailableError(memoriesQuery.error)
  const hasNextPage = items.length >= MEMORY_PAGE_SIZE

  return (
    <div className="space-y-5">
      <StudioSectionCard
        title={<span className="studio-display-title text-[15px]">长期记忆</span>}
        actions={
          <div className="flex items-center gap-2">
            {isReadOnly && <StudioBadge tone="neutral">只读模式</StudioBadge>}
            <span className="text-xs studio-mono text-[var(--studio-ink-muted)]">
              {items.length} 条
            </span>
          </div>
        }
        bodyClassName="p-5"
      >
        <MemoryFilterToolbar
          scopeFilter={scopeFilter}
          namespaceIdFilter={namespaceIdFilter}
          categoryFilter={categoryFilter}
          shouldIncludePrivate={shouldIncludePrivate}
          isReadOnly={isReadOnly}
          isFetching={memoriesQuery.isFetching}
          onScopeChange={updateFilterAndResetPage(setScopeFilter)}
          onNamespaceIdChange={updateFilterAndResetPage(setNamespaceIdFilter)}
          onCategoryChange={updateFilterAndResetPage(setCategoryFilter)}
          onIncludePrivateChange={updateFilterAndResetPage(setShouldIncludePrivate)}
          onRefresh={() => void memoriesQuery.refetch()}
          onCreateNew={() => setEditingDraft(createInitialDraft(scopeFilter))}
        />
      </StudioSectionCard>

      <MemoryListAlerts isAgentOffline={isAgentOffline} queryError={memoriesQuery.error} />

      {!isAgentOffline && (
        <motion.div
          key={scopeFilter}
          variants={TAB_PANE_VARIANTS}
          initial="hidden"
          animate="visible"
        >
          <MemoryCardList
            items={items}
            isReadOnly={isReadOnly}
            onEdit={(item) => setEditingDraft(createInitialDraft(scopeFilter, item))}
            onRequestDelete={setPendingDeleteItem}
          />
        </motion.div>
      )}

      <MemoryPaginationBar
        pageIndex={pageIndex}
        hasNextPage={hasNextPage}
        isNextDisabled={isAgentOffline}
        isFetching={memoriesQuery.isFetching}
        onPrevPage={() => setPageIndex((prev) => Math.max(INITIAL_PAGE_INDEX, prev - 1))}
        onNextPage={() => setPageIndex((prev) => prev + 1)}
      />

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
            ? `确定要永久删除记忆「${pendingDeleteItem.title}」吗？此操作不可撤销。`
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
