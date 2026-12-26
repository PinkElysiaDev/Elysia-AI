import * as Tooltip from '@radix-ui/react-tooltip'
import { Eye, ListTree, Loader2, Power, RotateCcw, Save, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import {
  type JSX,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { LunarDiamondDot } from './LunarDiamondDot.tsx'
import { StudioBadge } from './StudioBadge.tsx'
import { StudioButton } from './StudioButton.tsx'
import { joinClassNames } from './ui-helpers.ts'

const CONTENT_MAX_WIDTH_PX = 1_240
const DOCK_EDGE_GUTTER_PX = 16
const LONG_PAGE_SCROLL_SLACK_PX = 48
const ESTIMATED_FIELD_ROW_HEIGHT_PX = 68
const ESTIMATED_SECTION_CHROME_HEIGHT_PX = 84
const DEFAULT_VIEWPORT_HEIGHT_PX = 900
const TOOLTIP_DELAY_MS = 300
const TOOLTIP_SIDE_OFFSET_PX = 8
const FALLBACK_DOCK_CLOSED_WIDTH_PX = 52
const FALLBACK_DOCK_OPEN_WIDTH_PX = 328
const TOOLBAR_INTERSECTION_THRESHOLD = 0.1
const MIN_OUTLINE_SECTIONS = 2
const IMPACT_DOT_SIZE_PX = 5
const OUTLINE_DOT_SIZE_PX = 4
const POPOVER_TRANSITION_DURATION_SEC = 0.16
const ACTION_STACK_OFFSET_Y_PX = 8
const POPOVER_ENTER_OFFSET_X_PX = -10
const POPOVER_EXIT_OFFSET_X_PX = -8
const POPOVER_HIDDEN_SCALE = 0.96

const DEFAULT_SAVE_LABEL = '保存并应用'
const PREVIEW_LABEL = '预览影响'
const OUTLINE_LABEL = '分区目录'
const CLEAN_HINT_TEXT = '当前没有未保存的修改'
const DIRTY_HINT_TEXT = '点击上方保存或预览按钮查看变更影响。'
const SAVING_HINT_TEXT = '正在保存配置并计算影响…'
const IMPACT_HEADING_PREVIEW = '变更影响预览'
const IMPACT_HEADING_APPLIED_HOT = '已保存 · 热更新生效'
const IMPACT_HEADING_APPLIED_RESTART = '需重启进程生效'
const CHANGED_POINTERS_PREFIX = '变更项：'
const AFFECTED_ENTRIES_PREFIX = '受影响实例：'
const NO_CHANGES_LABEL = '无变更'
const RESTARTING_LABEL = '正在重启…'
const RESTART_SERVICE_LABEL = '立即重启服务'
const ADVANCED_BADGE_LABEL = '高级'
const CLOSE_IMPACT_ARIA_LABEL = '关闭消息框'
const CLOSE_OUTLINE_ARIA_LABEL = '关闭目录'
const KEY_ESCAPE = 'Escape'
const RIGHT_DOCK_WIDTH_CSS_EXPR = 'var(--studio-right-dock-width, 0px)'
const FLOATING_DOCK_TEST_ID = 'floating-dock'
const FLOATING_DOCK_POPOVER_TEST_ID = 'floating-dock-popover'
const FLOATING_DOCK_POPOVER_CLOSE_TEST_ID = 'floating-dock-popover-close'
const FLOATING_DOCK_SAVE_TEST_ID = 'floating-dock-save'
const FLOATING_DOCK_PREVIEW_TEST_ID = 'floating-dock-preview'
const FLOATING_DOCK_OUTLINE_TEST_ID = 'floating-dock-outline'
const FLOATING_OUTLINE_ITEM_TEST_ID_PREFIX = 'floating-outline-item-'

const POPOVER_CARD_CLASS =
  'studio-glass-elevated w-[264px] max-w-[calc(100vw-88px-var(--studio-right-dock-width,0px))] rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] p-3 text-xs text-[var(--studio-ink-primary)] origin-left pointer-events-auto'
const DOCK_ICON_BUTTON_CLASS =
  'studio-press studio-glass-elevated h-9 w-9 inline-flex items-center justify-center rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline-strong)] text-[var(--studio-ink-primary)] hover:border-[var(--studio-accent-border)] hover:text-[var(--studio-accent)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
const DOCK_ICON_BUTTON_ACTIVE_CLASS =
  'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent)]'
const TOOLTIP_CONTENT_CLASS =
  'z-50 px-2 py-1 text-[11px] rounded-[var(--studio-radius-xs)] bg-[var(--studio-ink-primary)] text-[var(--studio-surface)] shadow-md'
const POPOVER_CLOSE_BUTTON_CLASS =
  'text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer'
const OUTLINE_ITEM_BASE_CLASS =
  'studio-press w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--studio-radius-xs)] text-left text-xs cursor-pointer'
const OUTLINE_ITEM_ACTIVE_CLASS =
  'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium'
const OUTLINE_ITEM_IDLE_CLASS =
  'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'

const ACTION_STACK_MOTION_PROPS = {
  initial: { opacity: 0, y: ACTION_STACK_OFFSET_Y_PX },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: ACTION_STACK_OFFSET_Y_PX },
} as const

const POPOVER_MOTION_PROPS = {
  initial: { opacity: 0, x: POPOVER_ENTER_OFFSET_X_PX, scale: POPOVER_HIDDEN_SCALE },
  animate: { opacity: 1, x: 0, scale: 1 },
  exit: { opacity: 0, x: POPOVER_EXIT_OFFSET_X_PX, scale: POPOVER_HIDDEN_SCALE },
  transition: { duration: POPOVER_TRANSITION_DURATION_SEC },
} as const

const IMPACT_TIER_LABELS: Readonly<Record<string, string>> = {
  L0: 'L0 · 立即生效（热更新）',
  L1: 'L1 · 重载插件生效',
  L2: 'L2 · 需重启进程生效',
}

type DockPopoverMode = 'impact' | 'outline' | null

/** Section entry listed inside the floating outline popover. */
export interface FloatingDockSectionItem {
  readonly id: string
  readonly title: string
  readonly isAdvanced?: boolean
  readonly fieldCount?: number
}

/** Dry-run or post-save impact metadata rendered inside the right-side popover message card. */
export interface FloatingDockImpactPreview {
  readonly isApplied: boolean
  readonly level: string
  readonly isRestartRequired: boolean
  readonly changedPointers: readonly string[]
  readonly affectedEntryIds?: readonly string[]
}

/** Props accepted by {@link StudioFloatingDock}. */
export interface StudioFloatingDockProps {
  /** Ref attached to the top action toolbar observed for out-of-view detection. */
  readonly toolbarAnchorRef: RefObject<HTMLElement | null>
  /** Whether the active form currently has unsaved changes. */
  readonly isDirty?: boolean
  /** Whether a save mutation is currently in flight. */
  readonly isSaving?: boolean
  /** Disables the save trigger when read-only or invalid. */
  readonly isSaveDisabled?: boolean
  /** Tooltip/accessible label for the primary save button. */
  readonly saveLabel?: string
  /** Icon rendered on the primary save button (`'save'` or `'power'`). */
  readonly saveIcon?: 'save' | 'power'
  /** Handler invoked when clicking the floating save button. */
  readonly onSave?: () => void
  /** Disables the preview trigger when clean or invalid. */
  readonly isPreviewDisabled?: boolean
  /** Optional handler invoked when clicking the floating preview button. */
  readonly onPreview?: () => void
  /** Latest dry-run or applied impact result rendered in the popover card. */
  readonly impactResult?: FloatingDockImpactPreview | null
  /** Whether a service restart request is currently running. */
  readonly isRestarting?: boolean
  /** Inline restart handler shown for applied L2 changes. */
  readonly onRequestRestart?: () => void
  /** Navigable section descriptors displayed in the outline popover. */
  readonly sections?: readonly FloatingDockSectionItem[]
  /** Optional currently active section ID highlighted inside the outline list. */
  readonly activeSectionId?: string | null
  /** Optional explicit expanded-height estimate overriding field-count heuristic. */
  readonly estimatedExpandedHeightPx?: number
  /** Total leaf field count (basic + advanced) used to determine whether the page exceeds one screen. */
  readonly estimatedFieldCount?: number
  /** Callback invoked when selecting a section row in the outline popover. */
  readonly onSelectSection?: (section: FloatingDockSectionItem) => void
  /** Suppresses the floating dock entirely when the host route locks viewport scrolling. */
  readonly isLocked?: boolean
}

function resolveMainElement(anchor: HTMLElement | null): HTMLElement | null {
  if (anchor !== null) {
    const closestMain = anchor.closest('main')
    if (closestMain instanceof HTMLElement) return closestMain
  }
  if (typeof document === 'undefined') return null
  return document.querySelector('main')
}

function computeDockLeftPx(
  mainRect: { readonly left: number; readonly right: number; readonly width: number },
  assemblyWidth: number,
): number {
  const contentRight =
    mainRect.left + (mainRect.width + Math.min(mainRect.width, CONTENT_MAX_WIDTH_PX)) / 2
  const idealLeft = contentRight - DOCK_EDGE_GUTTER_PX
  const minLeft = mainRect.left + DOCK_EDGE_GUTTER_PX
  const maxLeft = mainRect.right - assemblyWidth - DOCK_EDGE_GUTTER_PX
  return Math.max(minLeft, Math.min(idealLeft, maxLeft))
}

function resolveViewportHeight(clientHeight: number): number {
  if (clientHeight > 0) return clientHeight
  return typeof window !== 'undefined' ? window.innerHeight : DEFAULT_VIEWPORT_HEIGHT_PX
}

function resolveDockAssemblyWidth(
  assemblyElement: HTMLDivElement | null,
  isPopoverOpen: boolean,
): number {
  if (!isPopoverOpen) return FALLBACK_DOCK_CLOSED_WIDTH_PX
  const measuredWidth = assemblyElement?.getBoundingClientRect().width ?? 0
  return measuredWidth > 0 ? measuredWidth : FALLBACK_DOCK_OPEN_WIDTH_PX
}

function computeIsLongPage(params: {
  readonly scrollHeight: number
  readonly clientHeight: number
  readonly estimatedExpandedHeightPx?: number
  readonly estimatedFieldCount: number
  readonly sectionCount: number
}): boolean {
  const viewportHeight = resolveViewportHeight(params.clientHeight)
  const computedExpandedHeight =
    params.estimatedExpandedHeightPx ??
    params.estimatedFieldCount * ESTIMATED_FIELD_ROW_HEIGHT_PX +
      params.sectionCount * ESTIMATED_SECTION_CHROME_HEIGHT_PX
  return (
    params.scrollHeight > params.clientHeight + LONG_PAGE_SCROLL_SLACK_PX ||
    computedExpandedHeight >= viewportHeight
  )
}

function useDockGeometry(
  toolbarAnchorRef: RefObject<HTMLElement | null>,
  assemblyRef: RefObject<HTMLDivElement | null>,
  isPopoverOpen: boolean,
  isLocked: boolean,
) {
  const [leftPx, setLeftPx] = useState<number | null>(null)
  const [mainMetrics, setMainMetrics] = useState<{ scrollHeight: number; clientHeight: number }>({
    scrollHeight: 0,
    clientHeight: 0,
  })

  const measureDockGeometry = useCallback(() => {
    const mainElement = resolveMainElement(toolbarAnchorRef.current)
    if (!mainElement) {
      setLeftPx(null)
      return
    }
    const mainRect = mainElement.getBoundingClientRect()
    const assemblyWidth = resolveDockAssemblyWidth(assemblyRef.current, isPopoverOpen)
    if (mainRect.width > 0) {
      setLeftPx(computeDockLeftPx(mainRect, assemblyWidth))
    }
    setMainMetrics({
      scrollHeight: mainElement.scrollHeight,
      clientHeight: mainElement.clientHeight,
    })
  }, [assemblyRef, isPopoverOpen, toolbarAnchorRef])

  useLayoutEffect(() => {
    if (isLocked) return
    measureDockGeometry()
    const mainElement = resolveMainElement(toolbarAnchorRef.current)
    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && mainElement !== null) {
      resizeObserver = new ResizeObserver(() => measureDockGeometry())
      resizeObserver.observe(mainElement)
      if (assemblyRef.current !== null) resizeObserver.observe(assemblyRef.current)
    }
    window.addEventListener('resize', measureDockGeometry)
    mainElement?.addEventListener('scroll', measureDockGeometry, { passive: true })
    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', measureDockGeometry)
      mainElement?.removeEventListener('scroll', measureDockGeometry)
    }
  }, [assemblyRef, isLocked, measureDockGeometry, toolbarAnchorRef])

  return { leftPx, mainMetrics }
}

function useToolbarVisibilityObserver(
  toolbarAnchorRef: RefObject<HTMLElement | null>,
  isLocked: boolean,
): boolean {
  const [isOutOfView, setIsOutOfView] = useState(false)

  useEffect(() => {
    const target = toolbarAnchorRef.current
    if (isLocked || !target || typeof IntersectionObserver === 'undefined') {
      setIsOutOfView(false)
      return
    }
    const root = resolveMainElement(target)
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1]
        if (latest !== undefined) {
          setIsOutOfView(!latest.isIntersecting)
        }
      },
      { root, threshold: TOOLBAR_INTERSECTION_THRESHOLD },
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [isLocked, toolbarAnchorRef])

  return isOutOfView
}

function useDismissOnEscapeAndOutsideClick(params: {
  readonly isOpen: boolean
  readonly shouldDismissOnOutsideClick: boolean
  readonly containerRef: RefObject<HTMLElement | null>
  readonly onDismiss: () => void
}): void {
  const { isOpen, shouldDismissOnOutsideClick, containerRef, onDismiss } = params
  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === KEY_ESCAPE) onDismiss()
    }
    window.addEventListener('keydown', handleKeyDown)
    // Keep the outline popover pinned while the user clicks form fields or scrollbars;
    // only outside clicks on the transient impact card dismiss automatically.
    if (!shouldDismissOnOutsideClick) {
      return () => {
        window.removeEventListener('keydown', handleKeyDown)
      }
    }
    const handlePointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (
        target instanceof Node &&
        containerRef.current !== null &&
        !containerRef.current.contains(target)
      ) {
        onDismiss()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('mousedown', handlePointerDown)
    }
  }, [containerRef, isOpen, onDismiss, shouldDismissOnOutsideClick])
}

function DockTooltipButton(props: {
  readonly label: string
  readonly testId: string
  readonly isActive?: boolean
  readonly isDisabled?: boolean
  readonly onClick: () => void
  readonly children: JSX.Element
}): JSX.Element {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          data-testid={props.testId}
          aria-label={props.label}
          aria-pressed={props.isActive}
          disabled={props.isDisabled}
          onClick={props.onClick}
          className={joinClassNames(
            DOCK_ICON_BUTTON_CLASS,
            props.isActive && DOCK_ICON_BUTTON_ACTIVE_CLASS,
          )}
        >
          {props.children}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side="left"
          sideOffset={TOOLTIP_SIDE_OFFSET_PX}
          className={TOOLTIP_CONTENT_CLASS}
        >
          {props.label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

function PopoverHeader(props: {
  readonly title: string
  readonly closeAriaLabel: string
  readonly onClose: () => void
}): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="font-semibold text-[var(--studio-ink-primary)]">{props.title}</span>
      <button
        type="button"
        data-testid={FLOATING_DOCK_POPOVER_CLOSE_TEST_ID}
        aria-label={props.closeAriaLabel}
        onClick={props.onClose}
        className={POPOVER_CLOSE_BUTTON_CLASS}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

function resolveImpactHeading(impactResult: FloatingDockImpactPreview | null): string {
  if (!impactResult?.isApplied) return IMPACT_HEADING_PREVIEW
  return impactResult.isRestartRequired
    ? IMPACT_HEADING_APPLIED_RESTART
    : IMPACT_HEADING_APPLIED_HOT
}

function ImpactPopoverContent(props: {
  readonly isDirty: boolean
  readonly isSaving: boolean
  readonly impactResult: FloatingDockImpactPreview | null
  readonly isRestarting: boolean
  readonly onRequestRestart?: () => void
  readonly onClose: () => void
}): JSX.Element {
  const { impactResult } = props
  return (
    <div className="space-y-2">
      <PopoverHeader
        title={resolveImpactHeading(impactResult)}
        closeAriaLabel={CLOSE_IMPACT_ARIA_LABEL}
        onClose={props.onClose}
      />
      {props.isSaving && (
        <div className="flex items-center gap-1.5 text-[var(--studio-ink-secondary)]">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--studio-accent)]" />
          <span>{SAVING_HINT_TEXT}</span>
        </div>
      )}
      {!props.isSaving && impactResult !== null && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5">
            <LunarDiamondDot
              tone={impactResult.isRestartRequired ? 'warn' : 'ok'}
              sizePx={IMPACT_DOT_SIZE_PX}
            />
            <span className="text-[11px] text-[var(--studio-ink-secondary)]">
              {IMPACT_TIER_LABELS[impactResult.level] ?? impactResult.level}
            </span>
          </div>
          <div className="studio-mono text-[11px] text-[var(--studio-ink-muted)] break-all">
            {CHANGED_POINTERS_PREFIX}
            {impactResult.changedPointers.length > 0
              ? impactResult.changedPointers.join(', ')
              : NO_CHANGES_LABEL}
          </div>
          {impactResult.affectedEntryIds && impactResult.affectedEntryIds.length > 0 && (
            <div className="studio-mono text-[11px] text-[var(--studio-ink-muted)] break-all">
              {AFFECTED_ENTRIES_PREFIX}
              {impactResult.affectedEntryIds.join(', ')}
            </div>
          )}
          {impactResult.isApplied && impactResult.isRestartRequired && props.onRequestRestart && (
            <StudioButton
              variant="secondary"
              size="xs"
              icon={RotateCcw}
              isLoading={props.isRestarting}
              onClick={props.onRequestRestart}
              className="mt-1 w-full"
            >
              {props.isRestarting ? RESTARTING_LABEL : RESTART_SERVICE_LABEL}
            </StudioButton>
          )}
        </div>
      )}
      {!props.isSaving && impactResult === null && (
        <p className="text-[11px] text-[var(--studio-ink-muted)]">
          {props.isDirty ? DIRTY_HINT_TEXT : CLEAN_HINT_TEXT}
        </p>
      )}
    </div>
  )
}

function OutlinePopoverContent(props: {
  readonly sections: readonly FloatingDockSectionItem[]
  readonly activeSectionId: string | null
  readonly onSelectSection: (section: FloatingDockSectionItem) => void
  readonly onClose: () => void
}): JSX.Element {
  return (
    <div className="space-y-2">
      <PopoverHeader
        title={OUTLINE_LABEL}
        closeAriaLabel={CLOSE_OUTLINE_ARIA_LABEL}
        onClose={props.onClose}
      />
      <div className="max-h-64 overflow-y-auto space-y-0.5 pr-0.5">
        {props.sections.map((section) => {
          const isActive = section.id === props.activeSectionId
          return (
            <button
              key={section.id}
              type="button"
              data-testid={`${FLOATING_OUTLINE_ITEM_TEST_ID_PREFIX}${section.id}`}
              aria-current={isActive ? 'location' : undefined}
              onClick={() => props.onSelectSection(section)}
              className={joinClassNames(
                OUTLINE_ITEM_BASE_CLASS,
                isActive ? OUTLINE_ITEM_ACTIVE_CLASS : OUTLINE_ITEM_IDLE_CLASS,
              )}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <LunarDiamondDot tone={isActive ? 'accent' : 'idle'} sizePx={OUTLINE_DOT_SIZE_PX} />
                <span className="truncate">{section.title}</span>
              </span>
              {section.isAdvanced && (
                <StudioBadge tone="neutral">{ADVANCED_BADGE_LABEL}</StudioBadge>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function FloatingDockButtonColumn(props: {
  readonly shouldShowActionStack: boolean
  readonly shouldShowOutlineButton: boolean
  readonly popoverMode: DockPopoverMode
  readonly isDirty: boolean
  readonly isSaving: boolean
  readonly isSaveDisabled: boolean
  readonly isPreviewDisabled: boolean
  readonly saveLabel: string
  readonly saveIcon: 'save' | 'power'
  readonly hasSaveHandler: boolean
  readonly hasPreviewHandler: boolean
  readonly onSaveClick: () => void
  readonly onPreviewClick: () => void
  readonly onToggleOutline: () => void
}): JSX.Element {
  const SaveGlyph = props.saveIcon === 'power' ? Power : Save
  return (
    <div className="flex flex-col gap-2 pointer-events-auto shrink-0">
      {props.shouldShowActionStack && (
        <motion.div {...ACTION_STACK_MOTION_PROPS} className="flex flex-col gap-2">
          {props.hasSaveHandler && (
            <DockTooltipButton
              label={props.saveLabel}
              testId={FLOATING_DOCK_SAVE_TEST_ID}
              isActive={props.popoverMode === 'impact'}
              isDisabled={props.isSaveDisabled && props.isDirty}
              onClick={props.onSaveClick}
            >
              {props.isSaving ? (
                <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
              ) : (
                <SaveGlyph className="w-4 h-4" />
              )}
            </DockTooltipButton>
          )}
          {props.hasPreviewHandler && (
            <DockTooltipButton
              label={PREVIEW_LABEL}
              testId={FLOATING_DOCK_PREVIEW_TEST_ID}
              isDisabled={props.isPreviewDisabled && props.isDirty}
              onClick={props.onPreviewClick}
            >
              <Eye className="w-4 h-4" />
            </DockTooltipButton>
          )}
        </motion.div>
      )}
      {props.shouldShowOutlineButton && (
        <DockTooltipButton
          label={OUTLINE_LABEL}
          testId={FLOATING_DOCK_OUTLINE_TEST_ID}
          isActive={props.popoverMode === 'outline'}
          onClick={props.onToggleOutline}
        >
          <ListTree className="w-4 h-4" />
        </DockTooltipButton>
      )}
    </div>
  )
}

function FloatingDockPopover(props: {
  readonly popoverMode: DockPopoverMode
  readonly isDirty: boolean
  readonly isSaving: boolean
  readonly impactResult: FloatingDockImpactPreview | null
  readonly isRestarting: boolean
  readonly onRequestRestart?: () => void
  readonly sections: readonly FloatingDockSectionItem[]
  readonly activeSectionId: string | null
  readonly onSelectSection: (section: FloatingDockSectionItem) => void
  readonly onClose: () => void
}): JSX.Element {
  return (
    <AnimatePresence>
      {props.popoverMode !== null && (
        <motion.div
          key={props.popoverMode}
          data-testid={FLOATING_DOCK_POPOVER_TEST_ID}
          {...POPOVER_MOTION_PROPS}
          className={POPOVER_CARD_CLASS}
        >
          {props.popoverMode === 'impact' ? (
            <ImpactPopoverContent
              isDirty={props.isDirty}
              isSaving={props.isSaving}
              impactResult={props.impactResult}
              isRestarting={props.isRestarting}
              onRequestRestart={props.onRequestRestart}
              onClose={props.onClose}
            />
          ) : (
            <OutlinePopoverContent
              sections={props.sections}
              activeSectionId={props.activeSectionId}
              onSelectSection={props.onSelectSection}
              onClose={props.onClose}
            />
          )}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/**
 * Bottom-right floating action & section-outline dock anchored to the right gutter of `<main>`.
 * Action buttons (Save / Preview) appear only after the top toolbar scrolls out of view; the
 * section quick-jump button appears on pages whose expanded height exceeds one viewport.
 * Animated status and outline message cards always expand to the RIGHT of the button column.
 *
 * @param props - Anchor ref, action handlers, impact preview data, and section outline list.
 * @returns Floating dock assembly or `null` when hidden.
 */
export function StudioFloatingDock(props: StudioFloatingDockProps): JSX.Element | null {
  const {
    toolbarAnchorRef,
    isDirty = false,
    isSaving = false,
    isSaveDisabled = false,
    saveLabel = DEFAULT_SAVE_LABEL,
    saveIcon = 'save',
    onSave,
    isPreviewDisabled = false,
    onPreview,
    impactResult = null,
    isRestarting = false,
    onRequestRestart,
    sections = [],
    activeSectionId = null,
    estimatedExpandedHeightPx,
    estimatedFieldCount = 0,
    onSelectSection,
    isLocked = false,
  } = props

  const assemblyRef = useRef<HTMLDivElement | null>(null)
  const [popoverMode, setPopoverMode] = useState<DockPopoverMode>(null)
  const closePopover = useCallback(() => setPopoverMode(null), [])
  const isTopToolbarOutOfView = useToolbarVisibilityObserver(toolbarAnchorRef, isLocked)
  const { leftPx, mainMetrics } = useDockGeometry(
    toolbarAnchorRef,
    assemblyRef,
    popoverMode !== null,
    isLocked,
  )
  useDismissOnEscapeAndOutsideClick({
    isOpen: popoverMode !== null,
    shouldDismissOnOutsideClick: popoverMode === 'impact',
    containerRef: assemblyRef,
    onDismiss: closePopover,
  })

  if (isLocked) return null

  const isLongPage = computeIsLongPage({
    scrollHeight: mainMetrics.scrollHeight,
    clientHeight: mainMetrics.clientHeight,
    estimatedExpandedHeightPx,
    estimatedFieldCount,
    sectionCount: sections.length,
  })
  const shouldShowOutlineButton = sections.length >= MIN_OUTLINE_SECTIONS && isLongPage
  const shouldShowActionStack =
    isTopToolbarOutOfView && (onSave !== undefined || onPreview !== undefined)

  if (!shouldShowActionStack && !shouldShowOutlineButton && popoverMode === null) {
    return null
  }

  const handleSaveClick = (): void => {
    setPopoverMode('impact')
    if (isDirty || impactResult !== null) onSave?.()
  }

  const handlePreviewClick = (): void => {
    setPopoverMode('impact')
    if (isDirty) onPreview?.()
  }

  const handleSelectSection = (section: FloatingDockSectionItem): void => {
    onSelectSection?.(section)
  }

  const dockNode = (
    <Tooltip.Provider delayDuration={TOOLTIP_DELAY_MS}>
      <div
        ref={assemblyRef}
        data-testid={FLOATING_DOCK_TEST_ID}
        style={
          leftPx !== null
            ? { left: `${String(leftPx)}px` }
            : {
                right: `calc(${String(DOCK_EDGE_GUTTER_PX)}px + ${RIGHT_DOCK_WIDTH_CSS_EXPR})`,
              }
        }
        className="fixed bottom-7 z-20 flex items-end gap-2.5 pointer-events-none"
      >
        <FloatingDockButtonColumn
          shouldShowActionStack={shouldShowActionStack}
          shouldShowOutlineButton={shouldShowOutlineButton}
          popoverMode={popoverMode}
          isDirty={isDirty}
          isSaving={isSaving}
          isSaveDisabled={isSaveDisabled}
          isPreviewDisabled={isPreviewDisabled}
          saveLabel={saveLabel}
          saveIcon={saveIcon}
          hasSaveHandler={onSave !== undefined}
          hasPreviewHandler={onPreview !== undefined}
          onSaveClick={handleSaveClick}
          onPreviewClick={handlePreviewClick}
          onToggleOutline={() => setPopoverMode((prev) => (prev === 'outline' ? null : 'outline'))}
        />

        <FloatingDockPopover
          popoverMode={popoverMode}
          isDirty={isDirty}
          isSaving={isSaving}
          impactResult={impactResult}
          isRestarting={isRestarting}
          onRequestRestart={onRequestRestart}
          sections={sections}
          activeSectionId={activeSectionId}
          onSelectSection={handleSelectSection}
          onClose={closePopover}
        />
      </div>
    </Tooltip.Provider>
  )
  return typeof document !== 'undefined' ? createPortal(dockNode, document.body) : dockNode
}
