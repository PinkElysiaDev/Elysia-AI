import * as Dialog from '@radix-ui/react-dialog'
import { AlertTriangle, X } from 'lucide-react'
import type { JSX } from 'react'

/** Props accepted by the shared destructive-action confirmation dialog. */
export interface ConfirmDialogProps {
  /** Whether the confirmation modal is currently open. */
  readonly isOpen: boolean
  /** Short heading explaining the action being confirmed. */
  readonly title: string
  /** Detailed warning describing the consequence of confirming. */
  readonly description: string
  /** Label rendered on the primary confirm button (defaults to `'确认执行'`). */
  readonly confirmLabel?: string
  /** Label rendered on the cancel button (defaults to `'取消'`). */
  readonly cancelLabel?: string
  /** Visual emphasis for the confirm button (`'danger'` or `'primary'`). */
  readonly tone?: 'danger' | 'primary'
  /** Disables buttons while an async mutation is in flight. */
  readonly isPending?: boolean
  /** Callback invoked when the operator cancels or dismisses the modal. */
  readonly onCancel: () => void
  /** Callback invoked when the operator explicitly confirms the action. */
  readonly onConfirm: () => void
}

/**
 * Shared accessible Radix Dialog confirmation gate protecting destructive control-plane
 * mutations (deleting rules, revoking policies, removing memory rows, or applying routing overrides).
 *
 * @param props - Modal open state, messaging, tone, and confirm/cancel callbacks.
 * @returns Accessible confirmation dialog overlay.
 */
export function ConfirmDialog(props: ConfirmDialogProps): JSX.Element {
  const {
    isOpen,
    title,
    description,
    confirmLabel = '确认执行',
    cancelLabel = '取消',
    tone = 'danger',
    isPending = false,
    onCancel,
    onConfirm,
  } = props

  const confirmClass =
    tone === 'danger'
      ? 'bg-[var(--studio-danger)] text-white hover:opacity-90'
      : 'bg-[var(--studio-accent)] text-white hover:opacity-90'

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isPending) onCancel()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-describedby="studio-confirm-description"
          data-testid="studio-confirm-dialog"
          className="fixed left-1/2 top-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)] p-5 shadow-xl space-y-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertTriangle
                className={`w-4 h-4 shrink-0 ${
                  tone === 'danger' ? 'text-[var(--studio-danger)]' : 'text-[var(--studio-warn)]'
                }`}
              />
              <Dialog.Title className="text-sm font-semibold text-[var(--studio-ink-primary)]">
                {title}
              </Dialog.Title>
            </div>
            <button
              type="button"
              aria-label="关闭确认弹窗"
              disabled={isPending}
              onClick={onCancel}
              className="p-1 rounded text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] cursor-pointer disabled:opacity-45"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <Dialog.Description
            id="studio-confirm-description"
            className="text-xs leading-relaxed text-[var(--studio-ink-secondary)]"
          >
            {description}
          </Dialog.Description>
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={isPending}
              onClick={onCancel}
              className="px-3 py-1.5 text-xs rounded border border-[var(--studio-hairline)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer disabled:opacity-45"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              data-testid="studio-confirm-accept"
              disabled={isPending}
              onClick={onConfirm}
              className={`px-3 py-1.5 text-xs font-medium rounded cursor-pointer disabled:opacity-45 ${confirmClass}`}
            >
              {isPending ? '处理中…' : confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
