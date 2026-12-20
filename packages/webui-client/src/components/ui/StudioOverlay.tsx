import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import type { ComponentType, JSX, ReactNode } from 'react'
import {
  MODAL_BACKDROP_VARIANTS,
  MODAL_PANEL_VARIANTS,
  SLIDE_OVER_VARIANTS,
} from '../../lib/motion.ts'
import { StudioButton } from './StudioButton.tsx'

const DEFAULT_SLIDE_OVER_WIDTH_PX = 480
const CLOSE_LABEL = '关闭'

const MODAL_SIZE_CLASS = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
} as const

type IconComponent = ComponentType<{ className?: string }>

interface OverlayBaseProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly icon?: IconComponent
  readonly footer?: ReactNode
  readonly children?: ReactNode
  readonly testId?: string
  /** When `false`, Escape and outside clicks are ignored (e.g. while a save is in flight). */
  readonly isDismissible?: boolean
}

/** Props accepted by {@link StudioModal}. */
export interface StudioModalProps extends OverlayBaseProps {
  readonly size?: keyof typeof MODAL_SIZE_CLASS
}

/** Props accepted by {@link StudioSlideOver}. */
export interface StudioSlideOverProps extends OverlayBaseProps {
  readonly widthPx?: number
}

function OverlayHeader(props: {
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly icon?: IconComponent
  readonly onClose: () => void
  readonly isDismissible: boolean
}): JSX.Element {
  const Icon = props.icon
  return (
    <div className="flex items-start gap-3 px-5 pt-4 pb-3">
      {Icon !== undefined && (
        <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--studio-radius-sm)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent)]">
          <Icon className="w-4 h-4" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <Dialog.Title className="studio-title text-sm">{props.title}</Dialog.Title>
        {props.description !== undefined && (
          <Dialog.Description className="mt-1 text-xs leading-relaxed text-[var(--studio-ink-muted)]">
            {props.description}
          </Dialog.Description>
        )}
      </div>
      {props.isDismissible && (
        <StudioButton
          variant="ghost"
          size="sm"
          isIconOnly
          icon={X}
          aria-label={CLOSE_LABEL}
          onClick={props.onClose}
        />
      )}
    </div>
  )
}

function OverlayFooter(props: { readonly children?: ReactNode }): JSX.Element | null {
  if (props.children === undefined) return null
  return (
    <div className="flex items-center justify-end gap-2 px-5 py-3 studio-hairline-t">
      {props.children}
    </div>
  )
}

/** Radix wires `aria-describedby` itself when a description renders; opt out otherwise. */
function describedByOverride(description: ReactNode): { readonly 'aria-describedby'?: undefined } {
  return description === undefined ? { 'aria-describedby': undefined } : {}
}

function handleOpenChange(props: OverlayBaseProps, isNextOpen: boolean): void {
  if (!isNextOpen && props.isDismissible !== false) props.onClose()
}

/**
 * Centered Plane-4 glass modal that rises out of a soft blur and dissolves on exit.
 * Built on Radix Dialog for focus trapping, Escape handling and screen-reader semantics.
 */
export function StudioModal(props: StudioModalProps): JSX.Element {
  const isDismissible = props.isDismissible !== false
  return (
    <Dialog.Root
      open={props.isOpen}
      onOpenChange={(isNextOpen) => handleOpenChange(props, isNextOpen)}
    >
      <AnimatePresence>
        {props.isOpen && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <motion.div
                variants={MODAL_BACKDROP_VARIANTS}
                initial="hidden"
                animate="visible"
                exit="hidden"
                className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-4 pt-[10vh] pb-8 bg-[var(--studio-backdrop)] backdrop-blur-[2px]"
              >
                <Dialog.Content asChild forceMount {...describedByOverride(props.description)}>
                  <motion.div
                    data-testid={props.testId}
                    variants={MODAL_PANEL_VARIANTS}
                    initial="hidden"
                    animate="visible"
                    exit="exit"
                    className={`studio-glass-elevated studio-filament-top w-full ${
                      MODAL_SIZE_CLASS[props.size ?? 'md']
                    } rounded-[var(--studio-radius-lg)] border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]`}
                  >
                    <OverlayHeader
                      title={props.title}
                      description={props.description}
                      icon={props.icon}
                      onClose={props.onClose}
                      isDismissible={isDismissible}
                    />
                    <div className="max-h-[68vh] overflow-y-auto px-5 pb-4">{props.children}</div>
                    <OverlayFooter>{props.footer}</OverlayFooter>
                  </motion.div>
                </Dialog.Content>
              </motion.div>
            </Dialog.Overlay>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  )
}

/**
 * Right-edge Plane-4 glass drawer for details that should not push the page layout around
 * (package details, verbose arguments, record inspection).
 */
export function StudioSlideOver(props: StudioSlideOverProps): JSX.Element {
  const isDismissible = props.isDismissible !== false
  const widthPx = props.widthPx ?? DEFAULT_SLIDE_OVER_WIDTH_PX
  return (
    <Dialog.Root
      open={props.isOpen}
      onOpenChange={(isNextOpen) => handleOpenChange(props, isNextOpen)}
    >
      <AnimatePresence>
        {props.isOpen && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <motion.div
                variants={MODAL_BACKDROP_VARIANTS}
                initial="hidden"
                animate="visible"
                exit="hidden"
                className="fixed inset-0 z-50 bg-[var(--studio-backdrop)]"
              />
            </Dialog.Overlay>
            <Dialog.Content asChild forceMount {...describedByOverride(props.description)}>
              <motion.aside
                data-testid={props.testId}
                variants={SLIDE_OVER_VARIANTS}
                initial="hidden"
                animate="visible"
                exit="hidden"
                style={{ width: `min(${String(widthPx)}px, 100vw)` }}
                className="studio-glass-elevated fixed right-0 top-0 bottom-0 z-50 flex flex-col border-l border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]"
              >
                <OverlayHeader
                  title={props.title}
                  description={props.description}
                  icon={props.icon}
                  onClose={props.onClose}
                  isDismissible={isDismissible}
                />
                <div className="flex-1 overflow-y-auto px-5 pb-5">{props.children}</div>
                <OverlayFooter>{props.footer}</OverlayFooter>
              </motion.aside>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  )
}
