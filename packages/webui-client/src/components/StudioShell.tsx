import type {
  ControlPlaneInstalledPluginSummary,
  McpAppManifestEntry,
  WebuiNavPageRegistration,
} from '@elysia-ai/webui/contracts'
import * as Tooltip from '@radix-ui/react-tooltip'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type CSSProperties, type JSX, type ReactNode, useEffect, useState } from 'react'
import {
  PAGE_TRANSITION_VARIANTS,
  pickTransition,
  SPRING_WING_UNFOLD,
  VEIL_EXIT_TRANSITION,
} from '../lib/motion.ts'
import { type StudioRoute, StudioRouteKind } from '../lib/router.ts'
import { DEFAULT_AGENT_COMPANION_WIDTH_PX, MIN_AGENT_COMPANION_WIDTH_PX } from '../lib/store.ts'
import { resolveShellTitle, StudioPage } from './shell/navigation.ts'
import { SidebarRail } from './shell/SidebarRail.tsx'
import {
  BuildUpdateBannerView,
  PendingApprovalButtonView,
  type StudioWsStatus,
  WsReconnectBannerView,
  WsStatusPillView,
} from './shell/StatusViews.tsx'
import { InspectorDrawer, StudioTopBar } from './shell/StudioChrome.tsx'
import { STUDIO_TOOLTIP_DELAY_MS } from './shell/StudioTooltip.tsx'

export { BUILTIN_PAGE_TO_ROUTE, StudioPage } from './shell/navigation.ts'
export {
  BuildUpdateBannerView,
  PendingApprovalButtonView,
  type StudioWsStatus,
  WsReconnectBannerView,
  WsStatusPillView,
} from './shell/StatusViews.tsx'
export {
  STUDIO_TOOLTIP_DELAY_MS,
  StudioTooltip,
  type StudioTooltipProps,
} from './shell/StudioTooltip.tsx'

const KEY_EVENT_NAME = 'keydown'
const RESIZE_EVENT_NAME = 'resize'
const SIDEBAR_TOGGLE_SHORTCUT_KEY = 'b'
const DEFAULT_WS_STATUS: StudioWsStatus = 'idle'
const DEFAULT_INSPECTOR_TITLE = '详情栏'
const RIGHT_DOCK_WIDTH_CSS_VAR = '--studio-right-dock-width'
const ZERO_DOCK_WIDTH_CSS = '0px'
const DESKTOP_BREAKPOINT_PX = 1024
const DEFAULT_DESKTOP_VIEWPORT_WIDTH_PX = 1440
const COMPANION_GUTTER_PX = 8
const COMPANION_STAGE_EDGE_GUTTER_PX = 16
const COMPANION_MIN_MAIN_RESERVE_PX = 500
const COMPANION_SLIDE_OFFSET_PX = 16
const COMPANION_TRACK_KEY = 'studio-companion-track'
const SHELL_ROOT_CLASS =
  'h-screen w-screen flex flex-col overflow-clip bg-[var(--studio-chrome)] text-[var(--studio-ink-primary)]'
const WORKSPACE_STAGE_CLASS = 'flex-1 min-w-0 flex overflow-clip p-2'
const LEFT_CARD_CLASS =
  'relative flex-1 min-w-0 flex flex-col overflow-clip rounded-[16px] border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] shadow-[var(--studio-shadow-key)]'
const COMPANION_DESKTOP_TRACK_CLASS = 'shrink-0 h-full overflow-clip'
const COMPANION_DESKTOP_INNER_CLASS = 'flex h-full'
const COMPANION_MOBILE_OVERLAY_CLASS = 'fixed inset-y-2 right-2 z-40 flex h-[calc(100vh-16px)]'
const MAIN_BASE_CLASS = 'relative flex-1 min-w-0 studio-aura bg-[var(--studio-canvas)]'
const MAIN_LOCKED_CLASS = `${MAIN_BASE_CLASS} overflow-clip`
const MAIN_SCROLLABLE_CLASS = `${MAIN_BASE_CLASS} overflow-y-auto studio-scroll-stable`
const PAGE_CONTAINER_BASE_CLASS = 'flex flex-col'
const PAGE_CONTAINER_LOCKED_CLASS = `h-full ${PAGE_CONTAINER_BASE_CLASS}`
const PAGE_CONTAINER_SCROLLABLE_CLASS = `min-h-full ${PAGE_CONTAINER_BASE_CLASS}`
const NOOP = (): void => undefined

/** Props accepted by {@link StudioShell}. */
export interface StudioShellProps {
  readonly activePage: StudioPage
  readonly onSelectPage: (page: StudioPage) => void
  /** Optional typed History API route driving active highlight and top bar title. */
  readonly activeRoute?: StudioRoute
  /** Optional typed route navigation callback wired by the root router. */
  readonly onNavigateRoute?: (route: StudioRoute) => void
  /** Optional configured & core plugins rendered as a grouped tree inside the expanded sidebar. */
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  /** Optional manifest MCP Apps used to detect standalone/orphan apps for `扩展工作区`. */
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly theme: 'light' | 'dark'
  readonly onToggleTheme: () => void
  readonly isSidebarCollapsed: boolean
  readonly onToggleSidebar: () => void
  /** Optional direct WS status override (omit when using isolated `<WsStatusBadge />`). */
  readonly wsStatus?: StudioWsStatus
  /** Optional direct WS cursor override (omit when using isolated `<WsStatusBadge />`). */
  readonly lastSeq?: number | null
  /** Optional direct reconnect backoff override (omit when using `topBanners`). */
  readonly nextRetryMs?: number
  /** Optional direct build-update banner override (omit when using `topBanners`). */
  readonly hasBuildUpdate?: boolean
  /** Optional explicit refresh callback invoked when the user clicks the build-update banner. */
  readonly onApplyBuildUpdate?: () => void
  /** Optional direct pending-approval badge count (omit when using `pendingApprovalBadge`). */
  readonly pendingApprovalCount?: number
  /** Isolated leaf node rendering live WS status without re-rendering the shell tree. */
  readonly wsStatusBadge?: ReactNode
  /** Isolated leaf node rendering live reconnect/update/system-notice banners. */
  readonly topBanners?: ReactNode
  /** Isolated leaf node rendering live pending-approval count in the top bar. */
  readonly pendingApprovalBadge?: ReactNode
  readonly onOpenCommandPalette: () => void
  readonly isInspectorOpen?: boolean
  readonly inspectorTitle?: string
  readonly inspectorContent?: ReactNode
  readonly onToggleInspector?: () => void
  /** Whether the right-side docked Agent companion pane is open. */
  readonly isCompanionOpen?: boolean
  /** Current width (px) of the docked Agent companion pane (publishes `--studio-right-dock-width`). */
  readonly companionWidthPx?: number
  /** Disables width spring animations while the operator drags the companion resize handle. */
  readonly isCompanionResizing?: boolean
  /** Toggle callback for the top-bar Agent companion button. */
  readonly onToggleCompanion?: () => void
  /** Optional peer-sibling Agent companion card rendered beside the main workspace card. */
  readonly companionPane?: ReactNode
  /** Whether the long-term memory capability is available (defaults to `true` when omitted). */
  readonly hasMemory?: boolean
  /** Dynamic navigation pages contributed by active plugins via `ctx.webui.registerNavPage()`. */
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  /** Active custom plugin navPage ID when `activePage === StudioPage.CUSTOM_NAV`. */
  readonly activeCustomNavPageId?: string | null
  /** Callback invoked when the operator clicks a plugin-contributed custom `entryUrl` navPage. */
  readonly onSelectCustomNavPage?: (pageId: string) => void
  /** Whether any MCP Apps are registered in the active manifest. */
  readonly hasMcpApps?: boolean
  /** Canonical route identity driving unified entrance transitions inside `<main>`. */
  readonly pageTransitionKey?: string
  /** Locks `<main>` scrolling for full-viewport self-scrolling views (e.g. chat, logs). */
  readonly isViewportLocked?: boolean
  readonly children: ReactNode
}

function useSidebarToggleShortcut(onToggleSidebar: () => void): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const isToggleCombo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === SIDEBAR_TOGGLE_SHORTCUT_KEY
      if (!isToggleCombo) return
      event.preventDefault()
      onToggleSidebar()
    }
    window.addEventListener(KEY_EVENT_NAME, handleKeyDown)
    return () => window.removeEventListener(KEY_EVENT_NAME, handleKeyDown)
  }, [onToggleSidebar])
}

function renderDefaultTopBanners(
  props: StudioShellProps,
  wsStatus: StudioWsStatus,
  isReducedMotion: boolean,
): ReactNode {
  return (
    <>
      <WsReconnectBannerView
        wsStatus={wsStatus}
        nextRetryMs={props.nextRetryMs ?? 0}
        isReducedMotion={isReducedMotion}
      />
      <BuildUpdateBannerView
        hasBuildUpdate={props.hasBuildUpdate ?? false}
        onApplyBuildUpdate={props.onApplyBuildUpdate ?? NOOP}
        isReducedMotion={isReducedMotion}
      />
    </>
  )
}

function renderMainContent(
  children: ReactNode,
  pageTransitionKey: string | undefined,
  isReducedMotion: boolean,
  isViewportLocked: boolean,
): ReactNode {
  if (pageTransitionKey === undefined) return children
  return (
    <motion.div
      key={pageTransitionKey}
      variants={isReducedMotion ? undefined : PAGE_TRANSITION_VARIANTS}
      initial={isReducedMotion ? false : 'hidden'}
      animate="visible"
      className={isViewportLocked ? PAGE_CONTAINER_LOCKED_CLASS : PAGE_CONTAINER_SCROLLABLE_CLASS}
    >
      {children}
    </motion.div>
  )
}

function useViewportWidthPx(): number {
  const [viewportWidthPx, setViewportWidthPx] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : DEFAULT_DESKTOP_VIEWPORT_WIDTH_PX,
  )

  useEffect(() => {
    const handleResize = (): void => setViewportWidthPx(window.innerWidth)
    window.addEventListener(RESIZE_EVENT_NAME, handleResize)
    return () => window.removeEventListener(RESIZE_EVENT_NAME, handleResize)
  }, [])

  return viewportWidthPx
}

function resolveEffectiveCompanionWidthPx(
  requestedWidthPx: number,
  viewportWidthPx: number,
  isDesktop: boolean,
): number {
  const reservedWidthPx = isDesktop ? COMPANION_MIN_MAIN_RESERVE_PX : COMPANION_STAGE_EDGE_GUTTER_PX
  const maxResponsiveWidthPx = Math.max(
    MIN_AGENT_COMPANION_WIDTH_PX,
    viewportWidthPx - reservedWidthPx,
  )
  return Math.min(requestedWidthPx, maxResponsiveWidthPx)
}

function CompanionTrack(props: {
  readonly effectiveWidthPx: number
  readonly isDesktop: boolean
  readonly isResizing: boolean
  readonly isReducedMotion: boolean
  readonly children: ReactNode
}): JSX.Element {
  const activeTransition = pickTransition(
    props.isReducedMotion || props.isResizing,
    SPRING_WING_UNFOLD,
  )
  const exitTransition = pickTransition(props.isReducedMotion, VEIL_EXIT_TRANSITION)

  if (!props.isDesktop) {
    return (
      <motion.div
        style={{ width: props.effectiveWidthPx }}
        initial={props.isReducedMotion ? false : { x: COMPANION_SLIDE_OFFSET_PX, opacity: 0 }}
        animate={{ x: 0, opacity: 1 }}
        exit={{ x: COMPANION_SLIDE_OFFSET_PX, opacity: 0, transition: exitTransition }}
        transition={activeTransition}
        className={COMPANION_MOBILE_OVERLAY_CLASS}
      >
        {props.children}
      </motion.div>
    )
  }

  const totalTrackWidthPx = props.effectiveWidthPx + COMPANION_GUTTER_PX
  return (
    <motion.div
      initial={props.isReducedMotion ? false : { width: 0, opacity: 0 }}
      animate={{ width: totalTrackWidthPx, opacity: 1 }}
      exit={{ width: 0, opacity: 0, transition: exitTransition }}
      transition={activeTransition}
      className={COMPANION_DESKTOP_TRACK_CLASS}
    >
      <motion.div
        style={{ width: totalTrackWidthPx }}
        initial={props.isReducedMotion ? false : { x: COMPANION_SLIDE_OFFSET_PX }}
        animate={{ x: 0 }}
        exit={{ x: COMPANION_SLIDE_OFFSET_PX, transition: exitTransition }}
        transition={activeTransition}
        className={COMPANION_DESKTOP_INNER_CLASS}
      >
        {props.children}
      </motion.div>
    </motion.div>
  )
}

/**
 * Dual-card Studio shell hosting the sidebar rail directly on `--studio-chrome`, the main
 * workspace as an independent rounded card, and the optional companion Agent card as a peer
 * sibling animated without text-reflow jitter.
 *
 * @param props - Navigation, connection status, theme, plugin tree, and detail-drawer controls.
 * @returns Full-viewport control plane application frame.
 */
export function StudioShell(props: StudioShellProps): JSX.Element {
  const isReducedMotion = Boolean(useReducedMotion())
  const viewportWidthPx = useViewportWidthPx()
  const isDesktop = viewportWidthPx >= DESKTOP_BREAKPOINT_PX
  const hasMemory = props.hasMemory ?? true
  const wsStatus = props.wsStatus ?? DEFAULT_WS_STATUS
  const isViewportLocked = props.isViewportLocked === true
  useSidebarToggleShortcut(props.onToggleSidebar)

  const activeTitle = resolveShellTitle({
    activeRoute: props.activeRoute,
    activePage: props.activePage,
    activeCustomNavPageId: props.activeCustomNavPageId,
    configuredPlugins: props.configuredPlugins,
    manifestMcpApps: props.manifestMcpApps,
    dynamicNavPages: props.dynamicNavPages,
    hasMemory,
  })
  const wsStatusBadge = props.wsStatusBadge ?? (
    <WsStatusPillView wsStatus={wsStatus} lastSeq={props.lastSeq ?? null} />
  )
  const pendingApprovalBadge = props.pendingApprovalBadge ?? (
    <PendingApprovalButtonView
      pendingApprovalCount={props.pendingApprovalCount ?? 0}
      onOpenApprovals={() =>
        props.onNavigateRoute
          ? props.onNavigateRoute({ kind: StudioRouteKind.CHAT })
          : props.onSelectPage(StudioPage.CHAT)
      }
    />
  )
  const topBanners = props.topBanners ?? renderDefaultTopBanners(props, wsStatus, isReducedMotion)
  const isCompanionButtonActive = props.isCompanionOpen === true
  const hasRightPane = Boolean(props.companionPane)
  const requestedCompanionWidthPx = props.companionWidthPx ?? DEFAULT_AGENT_COMPANION_WIDTH_PX
  const effectiveCompanionWidthPx = resolveEffectiveCompanionWidthPx(
    requestedCompanionWidthPx,
    viewportWidthPx,
    isDesktop,
  )
  const shellRootStyle = {
    [RIGHT_DOCK_WIDTH_CSS_VAR]: hasRightPane
      ? `${String(effectiveCompanionWidthPx + COMPANION_GUTTER_PX)}px`
      : ZERO_DOCK_WIDTH_CSS,
  } as CSSProperties

  return (
    <Tooltip.Provider delayDuration={STUDIO_TOOLTIP_DELAY_MS}>
      <div className={SHELL_ROOT_CLASS} style={shellRootStyle}>
        {topBanners}
        <div className="flex-1 min-h-0 flex overflow-clip">
          <SidebarRail
            activePage={props.activePage}
            activeRoute={props.activeRoute}
            activeCustomNavPageId={props.activeCustomNavPageId ?? null}
            isSidebarCollapsed={props.isSidebarCollapsed}
            isReducedMotion={isReducedMotion}
            hasMemory={hasMemory}
            hasMcpApps={props.hasMcpApps ?? true}
            configuredPlugins={props.configuredPlugins}
            manifestMcpApps={props.manifestMcpApps}
            dynamicNavPages={props.dynamicNavPages}
            onSelectPage={props.onSelectPage}
            onNavigateRoute={props.onNavigateRoute}
            onSelectCustomNavPage={props.onSelectCustomNavPage}
            onToggleSidebar={props.onToggleSidebar}
          />
          <div className={WORKSPACE_STAGE_CLASS}>
            <div className={LEFT_CARD_CLASS}>
              <StudioTopBar
                title={activeTitle}
                wsStatusBadge={wsStatusBadge}
                pendingApprovalBadge={pendingApprovalBadge}
                theme={props.theme}
                isCompanionOpen={isCompanionButtonActive}
                onOpenCommandPalette={props.onOpenCommandPalette}
                onToggleCompanion={props.onToggleCompanion}
                onToggleInspector={props.onToggleInspector}
                onToggleTheme={props.onToggleTheme}
              />
              <div className="flex-1 min-h-0 flex overflow-clip relative">
                <main className={isViewportLocked ? MAIN_LOCKED_CLASS : MAIN_SCROLLABLE_CLASS}>
                  {renderMainContent(
                    props.children,
                    props.pageTransitionKey,
                    isReducedMotion,
                    isViewportLocked,
                  )}
                </main>
                {props.onToggleInspector && (
                  <InspectorDrawer
                    isOpen={props.isInspectorOpen === true}
                    title={props.inspectorTitle ?? DEFAULT_INSPECTOR_TITLE}
                    content={props.inspectorContent}
                    isReducedMotion={isReducedMotion}
                    onClose={props.onToggleInspector}
                  />
                )}
              </div>
            </div>
            <AnimatePresence initial={false}>
              {props.companionPane && (
                <CompanionTrack
                  key={COMPANION_TRACK_KEY}
                  effectiveWidthPx={effectiveCompanionWidthPx}
                  isDesktop={isDesktop}
                  isResizing={props.isCompanionResizing === true}
                  isReducedMotion={isReducedMotion}
                >
                  {props.companionPane}
                </CompanionTrack>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>
    </Tooltip.Provider>
  )
}
