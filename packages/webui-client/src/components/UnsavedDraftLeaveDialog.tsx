import { AlertTriangle, ArrowUpRight } from 'lucide-react'
import { type JSX, useRef } from 'react'
import type { UnsavedDraftChangeItem, UnsavedDraftEntry } from '../lib/store.ts'
import { StudioButton, StudioModal } from './ui/index.ts'
import { joinClassNames } from './ui/ui-helpers.ts'

const DEFAULT_DRAFT_LABEL = '当前表单'
const DIALOG_TITLE = '存在未保存草稿，确认离开？'
const DIALOG_CANCEL_LABEL = '留在此页'
const DIALOG_CONFIRM_LABEL = '丢弃草稿并切换'
const LOCATE_HINT_LABEL = '点击定位'
const DRAFT_LABEL_SEPARATOR = '、'
const CHANGE_ITEM_BASE_CLASS =
  'studio-press group w-full flex items-center justify-between gap-3 px-3 py-2 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-left text-xs transition-colors'
const CHANGE_ITEM_INTERACTIVE_CLASS =
  'hover:border-[var(--studio-accent-border)] hover:bg-[var(--studio-accent-soft)] cursor-pointer'
const CHANGE_ITEM_DISABLED_CLASS = 'opacity-85 cursor-default'

/** Props accepted by {@link UnsavedDraftLeaveDialog}. */
export interface UnsavedDraftLeaveDialogProps {
  /** Whether the confirmation modal is currently visible. */
  readonly isOpen: boolean
  /** Fallback label displayed when no keyed entries carry a title. */
  readonly fallbackLabel: string | null
  /** Keyed unsaved-draft entries collected from active editors/tabs. */
  readonly drafts: Readonly<Record<string, UnsavedDraftEntry>>
  /** Close the dialog while keeping all unsaved drafts intact. */
  readonly onCancel: () => void
  /** Discard all unsaved drafts and proceed with navigation. */
  readonly onConfirm: () => void
}

interface FlattenedDraftRow {
  readonly key: string
  readonly item: UnsavedDraftChangeItem
}

function flattenDraftRows(entries: readonly UnsavedDraftEntry[]): readonly FlattenedDraftRow[] {
  const rows: FlattenedDraftRow[] = []
  for (const entry of entries) {
    for (const item of entry.changes) {
      rows.push({ key: `${entry.sourceId}:${item.id}`, item })
    }
  }
  return rows
}

function formatLeaveDialogDescription(activeLabel: string, changeCount: number): string {
  if (changeCount > 0) {
    return `「${activeLabel}」共有 ${String(changeCount)} 项未保存修改。点击任意条目可返回并立即定位，切换页面将丢弃这些草稿。`
  }
  return `「${activeLabel}」仍有未保存的修改。切换页面将丢弃本次未提交草稿，确认继续吗？`
}

function DraftChangeRow(props: {
  readonly item: UnsavedDraftChangeItem
  readonly onLocateClick: (item: UnsavedDraftChangeItem) => void
}): JSX.Element {
  const { item } = props
  const canLocate = item.onLocate !== undefined
  const titleText = item.sectionTitle ? `${item.sectionTitle} · ${item.label}` : item.label

  return (
    <button
      type="button"
      data-testid={`unsaved-change-item-${item.id}`}
      disabled={!canLocate}
      onClick={() => props.onLocateClick(item)}
      className={joinClassNames(
        CHANGE_ITEM_BASE_CLASS,
        canLocate ? CHANGE_ITEM_INTERACTIVE_CLASS : CHANGE_ITEM_DISABLED_CLASS,
      )}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium text-[var(--studio-ink-primary)] truncate">{titleText}</div>
        {item.summary && (
          <div className="inline-flex items-center px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[11px] text-[var(--studio-ink-secondary)] studio-mono max-w-full truncate">
            {item.summary}
          </div>
        )}
      </div>
      {canLocate && (
        <span className="shrink-0 inline-flex items-center gap-1 text-[11px] text-[var(--studio-ink-muted)] group-hover:text-[var(--studio-accent-ink)] transition-colors">
          <span>{LOCATE_HINT_LABEL}</span>
          <ArrowUpRight className="w-3.5 h-3.5" />
        </span>
      )}
    </button>
  )
}

/**
 * Centered leave-confirmation dialog listing every modified field or section across all dirty
 * editors. Single-clicking any change row closes the modal without discarding and jumps straight
 * to that field or section (auto-expanding advanced panels when needed).
 *
 * @param props - Visibility, keyed unsaved drafts, and cancel/confirm callbacks.
 * @returns Accessible centered confirmation modal.
 */
export function UnsavedDraftLeaveDialog(props: UnsavedDraftLeaveDialogProps): JSX.Element {
  const shouldPreventCloseAutoFocusRef = useRef(false)
  const entries = Object.values(props.drafts)
  const rows = flattenDraftRows(entries)
  const activeLabel =
    entries.length > 0
      ? entries.map((entry) => entry.label).join(DRAFT_LABEL_SEPARATOR)
      : (props.fallbackLabel ?? DEFAULT_DRAFT_LABEL)
  const description = formatLeaveDialogDescription(activeLabel, rows.length)

  const handleLocateClick = (item: UnsavedDraftChangeItem): void => {
    shouldPreventCloseAutoFocusRef.current = true
    props.onCancel()
    item.onLocate?.()
  }

  const handleCloseAutoFocus = (event: Event): void => {
    if (!shouldPreventCloseAutoFocusRef.current) return
    shouldPreventCloseAutoFocusRef.current = false
    event.preventDefault()
  }

  return (
    <StudioModal
      isOpen={props.isOpen}
      onClose={props.onCancel}
      onCloseAutoFocus={handleCloseAutoFocus}
      size="md"
      icon={AlertTriangle}
      title={DIALOG_TITLE}
      description={description}
      testId="studio-confirm-dialog"
      footer={
        <>
          <StudioButton variant="secondary" size="sm" onClick={props.onCancel}>
            {DIALOG_CANCEL_LABEL}
          </StudioButton>
          <StudioButton
            variant="danger"
            size="sm"
            data-testid="studio-confirm-accept"
            onClick={props.onConfirm}
          >
            {DIALOG_CONFIRM_LABEL}
          </StudioButton>
        </>
      }
    >
      {rows.length > 0 && (
        <div data-testid="unsaved-draft-change-list" className="space-y-1.5 pt-1">
          {rows.map((row) => (
            <DraftChangeRow key={row.key} item={row.item} onLocateClick={handleLocateClick} />
          ))}
        </div>
      )}
    </StudioModal>
  )
}
