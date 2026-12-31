import type {
  ControlPlaneInstalledPluginSummary,
  McpAppManifestEntry,
  WebuiNavPageRegistration,
} from '@elysia-ai/webui/contracts'
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import type { JSX, ReactNode } from 'react'
import {
  EASE_TAUT_OUT,
  EASE_VEIL_IN,
  pickTransition,
  SPRING_GOSSAMER_GLIDE,
  SPRING_WING_UNFOLD,
} from '../../lib/motion.ts'
import { PLUGIN_CATEGORIES } from '../../lib/plugin-categories.ts'
import { PluginStatusLogo } from '../../lib/plugin-icons.tsx'
import { resolveDefaultTabId, type SubShortcutDefinition } from '../../lib/plugin-workbench-tabs.ts'
import { isPluginIdMatchingPackage, type StudioRoute, StudioRouteKind } from '../../lib/router.ts'
import { SlotHost, SlotKind, SlotScope } from '../../slots/index.ts'
import { StudioButton } from '../ui/index.ts'
import {
  CORE_NAV_ITEMS,
  isMatchingPluginDetailRoute,
  isNavItemActive,
  type NavItemDefinition,
  resolveCollapsedShortcutItems,
  resolvePluginStatusTone,
  resolveStandaloneDynamicNavItems,
  resolveVisiblePluginShortcuts,
  StudioPage,
  SYSTEM_OPS_NAV_ITEMS,
  shouldShowExtensionsNavItem,
} from './navigation.ts'
import { StudioTooltip } from './StudioTooltip.tsx'

const COLLAPSED_SIDEBAR_WIDTH_PX = 56
const EXPANDED_SIDEBAR_WIDTH_PX = 256
const LABEL_SLIDE_OFFSET_PX = -4
const DIVIDER_LABEL_GAP_PX = 8
const MIDDLE_TRANSITION_SECONDS = 0.14
const MIDDLE_SLIDE_OFFSET_PX = -4
const TOGGLE_ICON_TRANSITION_SECONDS = 0.12
const TOGGLE_ICON_INITIAL_SCALE = 0.85
const NAV_PILL_EXPANDED_LAYOUT_ID = 'studio-nav-pill-expanded'
const NAV_PILL_COLLAPSED_LAYOUT_ID = 'studio-nav-pill-collapsed'
const MIDDLE_EXPANDED_KEY = 'expanded-tree'
const MIDDLE_COLLAPSED_KEY = 'collapsed-icons'
const TOGGLE_ICON_KEY_COLLAPSED = 'collapsed'
const TOGGLE_ICON_KEY_EXPANDED = 'expanded'
const SIDEBAR_TOGGLE_TEST_ID = 'sidebar-toggle-btn'
const SIDEBAR_SUB_TEST_ID_PREFIX = 'sidebar-sub-'
const SIDEBAR_PLUGIN_TEST_ID_PREFIX = 'sidebar-plugin-'
const SIDEBAR_COLLAPSED_PLUGIN_TEST_ID_PREFIX = 'sidebar-collapsed-plugin-'
const EMPTY_CONFIGURED_PLUGINS: readonly ControlPlaneInstalledPluginSummary[] = []
const SLOT_NAV_SIDEBAR = 'nav.sidebar'
const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const
const BRAND_LABEL = 'Elysia-AI Studio'
const SIDEBAR_ARIA_LABEL = '主导航栏'
const EXPAND_SIDEBAR_LABEL = '展开侧边栏'
const COLLAPSE_SIDEBAR_LABEL = '收起侧边栏'
const SECTION_LOADED_PLUGINS_LABEL = '已装载插件'
const SECTION_MODULES_LABEL = '功能模块'
const SECTION_SYSTEM_OPS_LABEL = '系统运维'
const DEFAULT_NAV_ICON_CLASS = 'w-4 h-4'
const COMPACT_NAV_ICON_CLASS = 'w-3.5 h-3.5'
const SIDEBAR_TOOLTIP_SIDE = 'right' as const
const SIDEBAR_ROW_PAD_CLASS = 'px-3'
const SIDEBAR_SUB_ROW_PAD_CLASS = 'px-2.5'
const SIDEBAR_ROW_BASE_CLASS =
  'studio-press relative w-full h-8 flex items-center gap-2.5 overflow-hidden rounded-[var(--studio-radius-sm)] text-xs cursor-pointer'
const SIDEBAR_ROW_ACTIVE_CLASS = 'text-[var(--studio-accent-ink)] font-medium'
const SIDEBAR_ROW_IDLE_CLASS =
  'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'
const SIDEBAR_ACTIVE_PILL_CLASS =
  'pointer-events-none absolute inset-0 rounded-[var(--studio-radius-sm)] bg-[var(--studio-surface)] border border-[var(--studio-accent-border)] shadow-[var(--studio-shadow-key)]'

function SidebarIntegratedDivider(props: {
  readonly label: string
  readonly isCollapsed: boolean
  readonly isReducedMotion: boolean
}): JSX.Element {
  const widthTransition = pickTransition(props.isReducedMotion, SPRING_WING_UNFOLD)
  return (
    <div className="h-5 flex items-center px-3 overflow-hidden">
      <motion.span
        initial={false}
        animate={{
          width: props.isCollapsed ? 0 : 'auto',
          opacity: props.isCollapsed ? 0 : 1,
          marginRight: props.isCollapsed ? 0 : DIVIDER_LABEL_GAP_PX,
        }}
        transition={widthTransition}
        aria-hidden={props.isCollapsed}
        className="studio-overline shrink-0 whitespace-nowrap overflow-hidden"
      >
        {props.label}
      </motion.span>
      <span aria-hidden className="flex-1 h-px bg-[var(--studio-hairline)]" />
    </div>
  )
}

function SidebarCategoryHeading(props: { readonly label: string }): JSX.Element {
  return (
    <div className="px-3 pt-2 pb-0.5 studio-overline whitespace-nowrap truncate">{props.label}</div>
  )
}

function SidebarRow(props: {
  readonly leading: ReactNode
  readonly label: string
  readonly tooltipLabel?: string
  readonly isActive: boolean
  readonly isCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly isSubRow?: boolean
  readonly pillLayoutId?: string
  readonly testId?: string
  readonly onSelect: () => void
}): JSX.Element {
  const glideTransition = pickTransition(props.isReducedMotion, SPRING_GOSSAMER_GLIDE)
  const widthTransition = pickTransition(props.isReducedMotion, SPRING_WING_UNFOLD)
  const horizontalPadClass = props.isSubRow ? SIDEBAR_SUB_ROW_PAD_CLASS : SIDEBAR_ROW_PAD_CLASS
  const pillLayoutId = props.pillLayoutId ?? NAV_PILL_EXPANDED_LAYOUT_ID

  return (
    <StudioTooltip
      label={props.tooltipLabel ?? props.label}
      side={SIDEBAR_TOOLTIP_SIDE}
      isEnabled={props.isCollapsed}
    >
      <button
        type="button"
        data-testid={props.testId}
        aria-label={props.label}
        aria-current={props.isActive ? 'page' : undefined}
        onClick={props.onSelect}
        className={`${SIDEBAR_ROW_BASE_CLASS} ${horizontalPadClass} ${
          props.isActive ? SIDEBAR_ROW_ACTIVE_CLASS : SIDEBAR_ROW_IDLE_CLASS
        }`}
      >
        {props.isActive && (
          <motion.span
            layoutId={props.isReducedMotion ? undefined : pillLayoutId}
            transition={glideTransition}
            aria-hidden
            className={SIDEBAR_ACTIVE_PILL_CLASS}
          />
        )}
        <span className="relative z-10 inline-flex w-4 h-4 items-center justify-center shrink-0">
          {props.leading}
        </span>
        <motion.span
          initial={false}
          animate={{
            opacity: props.isCollapsed ? 0 : 1,
            x: props.isCollapsed ? LABEL_SLIDE_OFFSET_PX : 0,
          }}
          transition={widthTransition}
          aria-hidden={props.isCollapsed}
          className="relative z-10 whitespace-nowrap truncate"
        >
          {props.label}
        </motion.span>
      </button>
    </StudioTooltip>
  )
}

function SidebarHeader(props: {
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly onToggleSidebar: () => void
}): JSX.Element {
  const widthTransition = pickTransition(props.isReducedMotion, SPRING_WING_UNFOLD)
  const iconTransition = pickTransition(props.isReducedMotion, {
    duration: TOGGLE_ICON_TRANSITION_SECONDS,
    ease: EASE_TAUT_OUT,
  })
  const toggleLabel = props.isSidebarCollapsed ? EXPAND_SIDEBAR_LABEL : COLLAPSE_SIDEBAR_LABEL
  const ToggleIcon = props.isSidebarCollapsed ? PanelLeftOpen : PanelLeftClose
  const toggleIconKey = props.isSidebarCollapsed
    ? TOGGLE_ICON_KEY_COLLAPSED
    : TOGGLE_ICON_KEY_EXPANDED

  return (
    <div className="h-11 px-2 flex items-center shrink-0 overflow-hidden">
      <motion.div
        initial={false}
        animate={{
          width: props.isSidebarCollapsed ? 0 : 'auto',
          opacity: props.isSidebarCollapsed ? 0 : 1,
        }}
        transition={widthTransition}
        aria-hidden={props.isSidebarCollapsed}
        className="overflow-hidden whitespace-nowrap"
      >
        <span className="studio-display-title inline-flex items-center pl-2 pr-1 text-[13px] whitespace-nowrap">
          {BRAND_LABEL}
        </span>
      </motion.div>
      <div className="shrink-0 ml-auto">
        <StudioTooltip label={toggleLabel} side={SIDEBAR_TOOLTIP_SIDE}>
          <StudioButton
            variant="ghost"
            size="md"
            data-testid={SIDEBAR_TOGGLE_TEST_ID}
            aria-label={toggleLabel}
            onClick={props.onToggleSidebar}
            className="w-10 px-0"
          >
            <AnimatePresence initial={false} mode="wait">
              <motion.span
                key={toggleIconKey}
                initial={{ opacity: 0, scale: TOGGLE_ICON_INITIAL_SCALE }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: TOGGLE_ICON_INITIAL_SCALE }}
                transition={iconTransition}
                className="inline-flex items-center justify-center"
              >
                <ToggleIcon className={COMPACT_NAV_ICON_CLASS} />
              </motion.span>
            </AnimatePresence>
          </StudioButton>
        </StudioTooltip>
      </div>
    </div>
  )
}

function PluginSubShortcutList(props: {
  readonly shortcuts: readonly SubShortcutDefinition[]
  readonly activeRoute?: StudioRoute
  readonly isReducedMotion: boolean
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
}): JSX.Element {
  return (
    <div className="pl-6 space-y-0.5">
      {props.shortcuts.map((shortcut) => {
        const ShortcutIcon = shortcut.icon
        return (
          <SidebarRow
            key={shortcut.id}
            leading={<ShortcutIcon className={COMPACT_NAV_ICON_CLASS} />}
            label={shortcut.label}
            isActive={isMatchingPluginDetailRoute(
              props.activeRoute,
              shortcut.packageName,
              shortcut.tab,
            )}
            isCollapsed={false}
            isReducedMotion={props.isReducedMotion}
            isSubRow
            testId={`${SIDEBAR_SUB_TEST_ID_PREFIX}${shortcut.packageName}-${shortcut.tab}`}
            onSelect={() => props.onNavigatePlugin(shortcut.packageName, shortcut.tab)}
          />
        )
      })}
    </div>
  )
}

function ConfiguredPluginRow(props: {
  readonly plugin: ControlPlaneInstalledPluginSummary
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly activeRoute?: StudioRoute
  readonly hasMemory: boolean
  readonly isReducedMotion: boolean
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
}): JSX.Element {
  const { plugin } = props
  const defaultTabId = resolveDefaultTabId(plugin.packageName)
  const isPluginActive =
    props.activeRoute?.kind === StudioRouteKind.PLUGIN_DETAIL &&
    isPluginIdMatchingPackage(props.activeRoute.packageName, plugin.packageName) &&
    (props.activeRoute.tab === undefined || props.activeRoute.tab === defaultTabId)
  const shortcuts = resolveVisiblePluginShortcuts(plugin, props.hasMemory, props.manifestMcpApps)

  return (
    <div className="space-y-0.5">
      <SidebarRow
        leading={
          <PluginStatusLogo
            packageName={plugin.packageName}
            category={plugin.manifest.category}
            iconDataUrl={plugin.iconDataUrl}
            tone={resolvePluginStatusTone(plugin)}
            className="w-4 h-4 shrink-0"
          />
        }
        label={plugin.manifest.displayName || plugin.packageName}
        isActive={isPluginActive}
        isCollapsed={false}
        isReducedMotion={props.isReducedMotion}
        testId={`${SIDEBAR_PLUGIN_TEST_ID_PREFIX}${plugin.packageName}`}
        onSelect={() => props.onNavigatePlugin(plugin.packageName)}
      />
      {shortcuts.length > 0 && (
        <PluginSubShortcutList
          shortcuts={shortcuts}
          activeRoute={props.activeRoute}
          isReducedMotion={props.isReducedMotion}
          onNavigatePlugin={props.onNavigatePlugin}
        />
      )}
    </div>
  )
}

function ConfiguredPluginTreeSection(props: {
  readonly configuredPlugins: readonly ControlPlaneInstalledPluginSummary[]
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly activeRoute?: StudioRoute
  readonly activePage: StudioPage
  readonly activeCustomNavPageId: string | null
  readonly hasMemory: boolean
  readonly isReducedMotion: boolean
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
  readonly onNavigateNavItem: (navItem: NavItemDefinition) => void
}): JSX.Element {
  const standaloneItems = resolveStandaloneDynamicNavItems(
    props.dynamicNavPages,
    props.configuredPlugins,
    props.hasMemory,
  )

  return (
    <div className="space-y-1.5">
      <SidebarIntegratedDivider
        label={SECTION_LOADED_PLUGINS_LABEL}
        isCollapsed={false}
        isReducedMotion={props.isReducedMotion}
      />
      {PLUGIN_CATEGORIES.map((category) => {
        const groupPlugins = props.configuredPlugins.filter(
          (plugin) => plugin.manifest.category === category.id,
        )
        if (groupPlugins.length === 0) return null
        return (
          <div key={category.id} className="space-y-0.5">
            <SidebarCategoryHeading label={category.label} />
            {groupPlugins.map((plugin) => (
              <ConfiguredPluginRow
                key={plugin.packageName}
                plugin={plugin}
                manifestMcpApps={props.manifestMcpApps}
                activeRoute={props.activeRoute}
                hasMemory={props.hasMemory}
                isReducedMotion={props.isReducedMotion}
                onNavigatePlugin={props.onNavigatePlugin}
              />
            ))}
          </div>
        )
      })}
      {standaloneItems.length > 0 && (
        <div className="space-y-0.5 pt-1">
          <SidebarNavGroup
            items={standaloneItems}
            activePage={props.activePage}
            activeRoute={props.activeRoute}
            activeCustomNavPageId={props.activeCustomNavPageId}
            isSidebarCollapsed={false}
            isReducedMotion={props.isReducedMotion}
            iconClassName={COMPACT_NAV_ICON_CLASS}
            onNavigateItem={props.onNavigateNavItem}
          />
        </div>
      )}
    </div>
  )
}

function SidebarNavGroup(props: {
  readonly items: readonly NavItemDefinition[]
  readonly activePage: StudioPage
  readonly activeRoute?: StudioRoute
  readonly activeCustomNavPageId: string | null
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly pillLayoutId?: string
  readonly iconClassName?: string
  readonly onNavigateItem: (navItem: NavItemDefinition) => void
}): JSX.Element {
  const iconClassName = props.iconClassName ?? DEFAULT_NAV_ICON_CLASS
  return (
    <>
      {props.items.map((navItem) => {
        const IconComponent = navItem.icon
        const leading =
          navItem.plugin !== undefined ? (
            <PluginStatusLogo
              packageName={navItem.plugin.packageName}
              category={navItem.plugin.manifest.category}
              iconDataUrl={navItem.plugin.iconDataUrl}
              tone={resolvePluginStatusTone(navItem.plugin)}
              className={iconClassName}
            />
          ) : (
            <IconComponent className={iconClassName} />
          )
        return (
          <SidebarRow
            key={navItem.id}
            leading={leading}
            label={navItem.label}
            tooltipLabel={navItem.tooltipLabel}
            isActive={isNavItemActive(
              navItem,
              props.activePage,
              props.activeRoute,
              props.activeCustomNavPageId,
            )}
            isCollapsed={props.isSidebarCollapsed}
            isReducedMotion={props.isReducedMotion}
            pillLayoutId={props.pillLayoutId}
            testId={
              navItem.plugin !== undefined
                ? `${SIDEBAR_COLLAPSED_PLUGIN_TEST_ID_PREFIX}${navItem.plugin.packageName}`
                : undefined
            }
            onSelect={() => props.onNavigateItem(navItem)}
          />
        )
      })}
    </>
  )
}

function SidebarMiddleSection(props: {
  readonly configuredPlugins: readonly ControlPlaneInstalledPluginSummary[]
  readonly collapsedShortcutItems: readonly NavItemDefinition[]
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly activePage: StudioPage
  readonly activeRoute?: StudioRoute
  readonly activeCustomNavPageId: string | null
  readonly hasMemory: boolean
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
  readonly onNavigateItem: (navItem: NavItemDefinition) => void
}): JSX.Element | null {
  const shouldShowExpandedTree = !props.isSidebarCollapsed && props.configuredPlugins.length > 0
  if (!shouldShowExpandedTree && props.collapsedShortcutItems.length === 0) return null

  const enterTransition = pickTransition(props.isReducedMotion, {
    duration: MIDDLE_TRANSITION_SECONDS,
    ease: EASE_TAUT_OUT,
  })
  const exitTransition = pickTransition(props.isReducedMotion, {
    duration: MIDDLE_TRANSITION_SECONDS,
    ease: EASE_VEIL_IN,
  })
  const middleMotionProps = {
    initial: props.isReducedMotion ? false : { opacity: 0, x: MIDDLE_SLIDE_OFFSET_PX },
    animate: { opacity: 1, x: 0, transition: enterTransition },
    exit: { opacity: 0, x: MIDDLE_SLIDE_OFFSET_PX, transition: exitTransition },
  } as const

  return (
    <AnimatePresence initial={false} mode="wait">
      {shouldShowExpandedTree ? (
        <motion.div key={MIDDLE_EXPANDED_KEY} {...middleMotionProps}>
          <ConfiguredPluginTreeSection
            configuredPlugins={props.configuredPlugins}
            manifestMcpApps={props.manifestMcpApps}
            dynamicNavPages={props.dynamicNavPages}
            activeRoute={props.activeRoute}
            activePage={props.activePage}
            activeCustomNavPageId={props.activeCustomNavPageId}
            hasMemory={props.hasMemory}
            isReducedMotion={props.isReducedMotion}
            onNavigatePlugin={props.onNavigatePlugin}
            onNavigateNavItem={props.onNavigateItem}
          />
        </motion.div>
      ) : (
        <motion.div key={MIDDLE_COLLAPSED_KEY} {...middleMotionProps} className="space-y-0.5">
          <SidebarIntegratedDivider
            label={SECTION_MODULES_LABEL}
            isCollapsed={props.isSidebarCollapsed}
            isReducedMotion={props.isReducedMotion}
          />
          <SidebarNavGroup
            items={props.collapsedShortcutItems}
            activePage={props.activePage}
            activeRoute={props.activeRoute}
            activeCustomNavPageId={props.activeCustomNavPageId}
            isSidebarCollapsed={props.isSidebarCollapsed}
            isReducedMotion={props.isReducedMotion}
            pillLayoutId={
              props.isSidebarCollapsed ? NAV_PILL_COLLAPSED_LAYOUT_ID : NAV_PILL_EXPANDED_LAYOUT_ID
            }
            onNavigateItem={props.onNavigateItem}
          />
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** Props accepted by {@link SidebarRail}. */
export interface SidebarRailProps {
  readonly activePage: StudioPage
  readonly activeRoute?: StudioRoute
  readonly activeCustomNavPageId: string | null
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly hasMemory: boolean
  readonly hasMcpApps: boolean
  readonly configuredPlugins?: readonly ControlPlaneInstalledPluginSummary[]
  readonly manifestMcpApps?: readonly McpAppManifestEntry[]
  readonly dynamicNavPages?: readonly WebuiNavPageRegistration[]
  readonly onSelectPage: (page: StudioPage) => void
  readonly onNavigateRoute?: (route: StudioRoute) => void
  readonly onSelectCustomNavPage?: (pageId: string) => void
  readonly onToggleSidebar: () => void
}

function dispatchSidebarItemNavigation(navItem: NavItemDefinition, props: SidebarRailProps): void {
  if (props.onNavigateRoute && navItem.targetRoute !== undefined) {
    props.onNavigateRoute(navItem.targetRoute)
    return
  }
  if (navItem.customPageId !== undefined) {
    props.onSelectCustomNavPage?.(navItem.customPageId)
    return
  }
  if (navItem.targetPage !== undefined) {
    props.onSelectPage(navItem.targetPage)
  }
}

function dispatchSidebarPluginNavigation(
  packageName: string,
  tab: string | undefined,
  props: SidebarRailProps,
): void {
  if (props.onNavigateRoute) {
    props.onNavigateRoute({
      kind: StudioRouteKind.PLUGIN_DETAIL,
      packageName,
      ...(tab !== undefined ? { tab } : {}),
    })
    return
  }
  props.onSelectPage(StudioPage.PLUGINS)
}

/**
 * Spring-animated left navigation rail hosting core routes, grouped plugin tree, and ops links.
 *
 * @param props - Active route, collapse state, plugin summaries, and navigation callbacks.
 * @returns Animated sidebar `<aside>` landmark.
 */
export function SidebarRail(props: SidebarRailProps): JSX.Element {
  const configuredPlugins = props.configuredPlugins ?? EMPTY_CONFIGURED_PLUGINS
  const widthTransition = pickTransition(props.isReducedMotion, SPRING_WING_UNFOLD)
  const shouldShowExtensions = shouldShowExtensionsNavItem({
    configuredPlugins: props.configuredPlugins,
    manifestMcpApps: props.manifestMcpApps,
    hasMcpApps: props.hasMcpApps,
  })
  const opsNavItems = shouldShowExtensions
    ? SYSTEM_OPS_NAV_ITEMS
    : SYSTEM_OPS_NAV_ITEMS.filter((navItem) => navItem.targetPage !== StudioPage.EXTENSIONS)

  const handleNavigateItem = (navItem: NavItemDefinition): void =>
    dispatchSidebarItemNavigation(navItem, props)
  const handleNavigatePlugin = (packageName: string, tab?: string): void =>
    dispatchSidebarPluginNavigation(packageName, tab, props)

  const collapsedShortcutItems = resolveCollapsedShortcutItems({
    configuredPlugins: props.configuredPlugins,
    dynamicNavPages: props.dynamicNavPages,
    hasMemory: props.hasMemory,
  })

  return (
    <motion.aside
      aria-label={SIDEBAR_ARIA_LABEL}
      initial={false}
      animate={{
        width: props.isSidebarCollapsed ? COLLAPSED_SIDEBAR_WIDTH_PX : EXPANDED_SIDEBAR_WIDTH_PX,
      }}
      transition={widthTransition}
      className="shrink-0 flex flex-col overflow-hidden bg-[var(--studio-chrome)]"
    >
      <SidebarHeader
        isSidebarCollapsed={props.isSidebarCollapsed}
        isReducedMotion={props.isReducedMotion}
        onToggleSidebar={props.onToggleSidebar}
      />
      <nav className="flex-1 py-2 px-2 space-y-2 overflow-y-auto overflow-x-hidden">
        <div className="space-y-0.5">
          <SidebarNavGroup
            items={CORE_NAV_ITEMS}
            activePage={props.activePage}
            activeRoute={props.activeRoute}
            activeCustomNavPageId={props.activeCustomNavPageId}
            isSidebarCollapsed={props.isSidebarCollapsed}
            isReducedMotion={props.isReducedMotion}
            onNavigateItem={handleNavigateItem}
          />
        </div>
        <SidebarMiddleSection
          configuredPlugins={configuredPlugins}
          collapsedShortcutItems={collapsedShortcutItems}
          manifestMcpApps={props.manifestMcpApps}
          dynamicNavPages={props.dynamicNavPages}
          activePage={props.activePage}
          activeRoute={props.activeRoute}
          activeCustomNavPageId={props.activeCustomNavPageId}
          hasMemory={props.hasMemory}
          isSidebarCollapsed={props.isSidebarCollapsed}
          isReducedMotion={props.isReducedMotion}
          onNavigatePlugin={handleNavigatePlugin}
          onNavigateItem={handleNavigateItem}
        />
        <SlotHost
          targetSlot={SLOT_NAV_SIDEBAR}
          kind={SlotKind.LIST}
          context={ROOT_SLOT_CONTEXT}
          className="pt-2 mt-2 studio-hairline-t"
        />
      </nav>
      <div className="shrink-0 py-2 px-2 space-y-0.5">
        <SidebarIntegratedDivider
          label={SECTION_SYSTEM_OPS_LABEL}
          isCollapsed={props.isSidebarCollapsed}
          isReducedMotion={props.isReducedMotion}
        />
        <SidebarNavGroup
          items={opsNavItems}
          activePage={props.activePage}
          activeRoute={props.activeRoute}
          activeCustomNavPageId={props.activeCustomNavPageId}
          isSidebarCollapsed={props.isSidebarCollapsed}
          isReducedMotion={props.isReducedMotion}
          onNavigateItem={handleNavigateItem}
        />
      </div>
    </motion.aside>
  )
}
