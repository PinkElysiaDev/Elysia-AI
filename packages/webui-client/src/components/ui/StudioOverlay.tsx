import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { motion } from 'motion/react'
import type { JSX, ReactNode } from 'react'
import {
  MODAL_BACKDROP_VARIANTS,
  MODAL_PANEL_VARIANTS,
  SLIDE_OVER_VARIANTS,
} from '../../lib/motion.ts'
import { StudioButton } from './StudioButton.tsx'
import { joinClassNames, type StudioIconComponent } from './ui-helpers.ts'

/** Data attribute marking portaled floating menus (dropdowns, suggestion popovers) that belong to Studio overlays. */
export const STUDIO_PORTAL_MENU_ATTR = 'data-studio-select-portal'
/** CSS selector matching any portaled floating menu managed by Studio overlays. */
export const STUDIO_PORTAL_MENU_SELECTOR = `[${STUDIO_PORTAL_MENU_ATTR}]`
/** Spreadable JSX attribute object marking a portaled floating menu as Studio overlay-safe. */
export const STUDIO_PORTAL_MENU_PROPS: Readonly<Record<typeof STUDIO_PORTAL_MENU_ATTR, ''>> = {
  [STUDIO_PORTAL_MENU_ATTR]: '',
}

/** Shared Plane-4 backdrop classes used by centered modals and the global command palette. */
export const STUDIO_OVERLAY_BACKDROP_CLASS =
  'fixed inset-0 z-50 flex justify-center overflow-y-auto bg-[var(--studio-backdrop)] backdrop-blur-[2px]'
/** Shared Plane-4 elevated glass panel classes used by Studio modal surfaces. */
export const STUDIO_GLASS_PANEL_CLASS =
  'studio-glass-elevated rounded-[var(--studio-radius-lg)] border border-[var(--studio-hairline)] text-[var(--studio-ink-primary)]'

const DEFAULT_SLIDE_OVER_WIDTH_PX = 480
const DEFAULT_MODAL_SIZE = 'md'
const CLOSE_LABEL = '关闭'
const MODAL_OVERLAY_BASE_CLASS = joinClassNames(STUDIO_OVERLAY_BACKDROP_CLASS, 'items-center')
const MODAL_COMPACT_HORIZON_PADDING_CLASS = 'px-4 pt-4 pb-[18vh] sm:px-6 sm:pt-6 sm:pb-[20vh]'
const MODAL_LARGE_HORIZON_PADDING_CLASS = 'px-4 pt-4 pb-[6vh] sm:px-6 sm:pt-6 sm:pb-[8vh]'
const MODAL_CONTENT_BASE_CLASS = joinClassNames(STUDIO_GLASS_PANEL_CLASS, 'my-auto w-full')
const SLIDE_OVER_BACKDROP_CLASS = 'fixed inset-0 z-50 bg-[var(--studio-backdrop)]'
const SLIDE_OVER_PANEL_CLASS =
  'studio-glass-elevated fixed right-0 top-0 bottom-0 z-50 flex flex-col studio-hairline-l text-[var(--studio-ink-primary)]'

const MODAL_SIZE_CLASS = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
} as const

// Raise compact dialogs toward the upper-center optical horizon while keeping tall forms clear of the top edge.
const MODAL_OVERLAY_PADDING_BY_SIZE: Readonly<Record<keyof typeof MODAL_SIZE_CLASS, string>> = {
  sm: MODAL_COMPACT_HORIZON_PADDING_CLASS,
  md: MODAL_COMPACT_HORIZON_PADDING_CLASS,
  lg: MODAL_LARGE_HORIZON_PADDING_CLASS,
  xl: MODAL_LARGE_HORIZON_PADDING_CLASS,
}

interface OverlayBaseProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly icon?: StudioIconComponent
  readonly footer?: ReactNode
  readonly children?: ReactNode
  readonly testId?: string
  /** When `false`, Escape and outside clicks are ignored (e.g. while a save is in flight). */
  readonly isDismissible?: boolean
}

/** Props accepted by {@link StudioModal}. */
export interface StudioModalProps extends OverlayBaseProps {
  readonly size?: keyof typeof MODAL_SIZE_CLASS
  /** Optional Radix close auto-focus hook (e.g. suppress focus restore during locate jumps). */
  readonly onCloseAutoFocus?: (event: Event) => void
}

/** Props accepted by {@link StudioSlideOver}. */
export interface StudioSlideOverProps extends OverlayBaseProps {
  readonly widthPx?: number
}

function OverlayHeader(props: {
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly icon?: StudioIconComponent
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
        <Dialog.Title className="studio-display-title text-lg leading-snug">
          {props.title}
        </Dialog.Title>
        {props.description !== undefined && (
          <Dialog.Description className="mt-1 text-[13px] leading-relaxed text-[var(--studio-ink-muted)]">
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
function buildDescribedByProps(description: ReactNode): {
  readonly 'aria-describedby'?: undefined
} {
  return description === undefined ? { 'aria-describedby': undefined } : {}
}

function handleOpenChange(isNextOpen: boolean, isDismissible: boolean, onClose: () => void): void {
  if (!isNextOpen && isDismissible) onClose()
}

function preventDismissOnPortalMenu(event: {
  readonly target: EventTarget | null
  preventDefault: () => void
}): void {
  if (event.target instanceof Element && event.target.closest(STUDIO_PORTAL_MENU_SELECTOR)) {
    event.preventDefault()
  }
}

/** Spreadable Radix Dialog outside-interaction handlers that keep portaled Studio menus clickable. */
export const STUDIO_PORTAL_SAFE_DIALOG_EVENTS = {
  onPointerDownOutside: preventDismissOnPortalMenu,
  onInteractOutside: preventDismissOnPortalMenu,
  onFocusOutside: preventDismissOnPortalMenu,
} as const

/**
 * Centered Plane-4 glass modal that rises out of a soft blur on arrival.
 * Built on Radix Dialog for focus trapping, Escape handling and screen-reader semantics.
 */
export function StudioModal(props: StudioModalProps): JSX.Element {
  const isDismissible = props.isDismissible ?? true
  const modalSize = props.size ?? DEFAULT_MODAL_SIZE
  return (
    <Dialog.Root
      open={props.isOpen}
      onOpenChange={(isNextOpen) => handleOpenChange(isNextOpen, isDismissible, props.onClose)}
    >
      <Dialog.Portal>
        <Dialog.Overlay asChild>
          <motion.div
            variants={MODAL_BACKDROP_VARIANTS}
            initial="hidden"
            animate="visible"
            className={joinClassNames(
              MODAL_OVERLAY_BASE_CLASS,
              MODAL_OVERLAY_PADDING_BY_SIZE[modalSize],
            )}
          >
            <Dialog.Content
              asChild
              onCloseAutoFocus={props.onCloseAutoFocus}
              {...STUDIO_PORTAL_SAFE_DIALOG_EVENTS}
              {...buildDescribedByProps(props.description)}
            >
              <motion.div
                data-testid={props.testId}
                variants={MODAL_PANEL_VARIANTS}
                initial="hidden"
                animate="visible"
                className={joinClassNames(MODAL_CONTENT_BASE_CLASS, MODAL_SIZE_CLASS[modalSize])}
              >
                <OverlayHeader
                  title={props.title}
                  description={props.description}
                  icon={props.icon}
                  onClose={props.onClose}
                  isDismissible={isDismissible}
                />
                {props.children !== undefined && (
                  <div className="max-h-[68vh] overflow-y-auto px-5 pb-4">{props.children}</div>
                )}
                <OverlayFooter>{props.footer}</OverlayFooter>
              </motion.div>
            </Dialog.Content>
          </motion.div>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

/**
 * Right-edge Plane-4 glass drawer for details that should not push the page layout around
 * (package details, verbose arguments, record inspection).
 */
export function StudioSlideOver(props: StudioSlideOverProps): JSX.Element {
  const isDismissible = props.isDismissible ?? true
  const widthPx = props.widthPx ?? DEFAULT_SLIDE_OVER_WIDTH_PX
  return (
    <Dialog.Root
      open={props.isOpen}
      onOpenChange={(isNextOpen) => handleOpenChange(isNextOpen, isDismissible, props.onClose)}
    >
      <Dialog.Portal>
        <Dialog.Overlay asChild>
          <motion.div
            variants={MODAL_BACKDROP_VARIANTS}
            initial="hidden"
            animate="visible"
            className={SLIDE_OVER_BACKDROP_CLASS}
          />
        </Dialog.Overlay>
        <Dialog.Content
          asChild
          {...STUDIO_PORTAL_SAFE_DIALOG_EVENTS}
          {...buildDescribedByProps(props.description)}
        >
          <motion.aside
            data-testid={props.testId}
            variants={SLIDE_OVER_VARIANTS}
            initial="hidden"
            animate="visible"
            style={{ width: `min(${String(widthPx)}px, 100vw)` }}
            className={SLIDE_OVER_PANEL_CLASS}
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
    </Dialog.Root>
  )
}
