import { AlertTriangle } from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import { StudioButton, StudioModal, type StudioModalProps } from './ui/index.ts'

const DEFAULT_CONFIRM_LABEL = '确认执行'
const DEFAULT_CANCEL_LABEL = '取消'
const PENDING_CONFIRM_LABEL = '处理中…'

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
  /** Optional modal width override forwarded to {@link StudioModal}. */
  readonly size?: StudioModalProps['size']
  /** Optional supplementary body content rendered inside the modal. */
  readonly children?: ReactNode
  /** Disables buttons while an async mutation is in flight. */
  readonly isPending?: boolean
  /** Callback invoked when the operator cancels or dismisses the modal. */
  readonly onCancel: () => void
  /** Callback invoked when the operator explicitly confirms the action. */
  readonly onConfirm: () => void
}

/**
 * Shared accessible confirmation modal protecting destructive control-plane mutations.
 *
 * @param props - Modal open state, messaging, tone, and confirm/cancel callbacks.
 * @returns Accessible confirmation dialog overlay.
 */
export function ConfirmDialog(props: ConfirmDialogProps): JSX.Element {
  const {
    isOpen,
    title,
    description,
    confirmLabel = DEFAULT_CONFIRM_LABEL,
    cancelLabel = DEFAULT_CANCEL_LABEL,
    tone = 'danger',
    size = 'sm',
    children,
    isPending = false,
    onCancel,
    onConfirm,
  } = props

  return (
    <StudioModal
      isOpen={isOpen}
      onClose={onCancel}
      isDismissible={!isPending}
      size={size}
      icon={AlertTriangle}
      title={title}
      description={description}
      testId="studio-confirm-dialog"
      footer={
        <>
          <StudioButton variant="secondary" size="sm" disabled={isPending} onClick={onCancel}>
            {cancelLabel}
          </StudioButton>
          <StudioButton
            variant={tone}
            size="sm"
            data-testid="studio-confirm-accept"
            isLoading={isPending}
            onClick={onConfirm}
          >
            {isPending ? PENDING_CONFIRM_LABEL : confirmLabel}
          </StudioButton>
        </>
      }
    >
      {children}
    </StudioModal>
  )
}
