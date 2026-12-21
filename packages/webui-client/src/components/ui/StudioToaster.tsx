import { X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type JSX, useEffect, useState } from 'react'
import { TOAST_VARIANTS } from '../../lib/motion.ts'
import {
  type StudioToast,
  type StudioToastInput,
  type StudioToastTone,
  useStudioStore,
} from '../../lib/store.ts'
import { LunarDiamondDot, type LunarTone } from './LunarDiamondDot.tsx'

const TOAST_DURATION_MS = 3_600
const ERROR_TOAST_DURATION_MS = 7_000
const DISMISS_LABEL = '关闭通知'
const TOASTER_REGION_LABEL = '通知'

const DIAMOND_TONE_BY_TOAST_TONE: Readonly<Record<StudioToastTone, LunarTone>> = {
  info: 'accent',
  success: 'ok',
  warn: 'warn',
  error: 'danger',
}

/**
 * Access the global toast dispatcher.
 *
 * @returns Function showing a floating toast and returning its id.
 */
export function useStudioToast(): (toast: StudioToastInput) => number {
  return useStudioStore((state) => state.pushToast)
}

function ToastCard(props: { readonly toast: StudioToast }): JSX.Element {
  const dismissToast = useStudioStore((state) => state.dismissToast)
  const [isHovered, setIsHovered] = useState(false)
  const { toast } = props
  const isError = toast.tone === 'error'

  useEffect(() => {
    if (isHovered) return
    const timer = window.setTimeout(
      () => dismissToast(toast.id),
      isError ? ERROR_TOAST_DURATION_MS : TOAST_DURATION_MS,
    )
    return () => window.clearTimeout(timer)
  }, [dismissToast, isError, isHovered, toast.id])

  return (
    <motion.li
      layout
      variants={TOAST_VARIANTS}
      initial="hidden"
      animate="visible"
      exit="exit"
      role={isError ? 'alert' : 'status'}
      data-tone={toast.tone}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className="studio-glass-elevated studio-filament-top pointer-events-auto flex w-[min(360px,calc(100vw-2.5rem))] items-start gap-3 rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] px-4 py-3"
    >
      <LunarDiamondDot tone={DIAMOND_TONE_BY_TOAST_TONE[toast.tone]} className="mt-1.5" />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium leading-relaxed text-[var(--studio-ink-primary)] break-words">
          {toast.message}
        </p>
        {toast.description !== undefined && (
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--studio-ink-muted)] break-words">
            {toast.description}
          </p>
        )}
      </div>
      <button
        type="button"
        aria-label={DISMISS_LABEL}
        onClick={() => dismissToast(toast.id)}
        className="studio-press -mr-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-faint)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
      >
        <X className="w-3 h-3" />
      </button>
    </motion.li>
  )
}

/**
 * Bottom-right stack of floating glass toasts — the single feedback channel for saves,
 * toggles and background actions across every Studio page.
 */
export function StudioToaster(): JSX.Element {
  const toasts = useStudioStore((state) => state.toasts)
  return (
    <ol
      aria-label={TOASTER_REGION_LABEL}
      className="pointer-events-none fixed bottom-5 right-5 z-[60] flex flex-col items-end gap-2"
    >
      <AnimatePresence initial={false}>
        {toasts.map((toast) => (
          <ToastCard key={toast.id} toast={toast} />
        ))}
      </AnimatePresence>
    </ol>
  )
}
