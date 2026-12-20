import type {
  ControlPlaneInstalledPluginSummary,
  McpAppManifestEntry,
  WebuiNavPageRegistration,
} from '@elysia-ai/webui/contracts'
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import type { JSX, ReactNode } from 'react'
import {
  pickTransition,
  SPRING_GOSSAMER_GLIDE,
  SPRING_WING_UNFOLD,
  TRANSITION_LABEL_FADE,
} from '../../lib/motion.ts'
import { PLUGIN_CATEGORIES } from '../../lib/plugin-categories.ts'
import { resolveDefaultTabId, type SubShortcutDefinition } from '../../lib/plugin-workbench-tabs.ts'
import { type StudioRoute, StudioRouteKind } from '../../lib/router.ts'
import { SlotHost, SlotKind, SlotScope } from '../../slots/index.ts'
import { LunarDiamondDot, StudioButton } from '../ui/index.ts'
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
const NAV_PILL_LAYOUT_ID = 'studio-nav-pill'
const SLOT_NAV_SIDEBAR = 'nav.sidebar'
const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const
const BRAND_LABEL = 'Elysia-AI Studio'

function SidebarSectionHeading(props: {
  readonly label: string
  readonly isCompact?: boolean
}): JSX.Element {
  return (
    <div className={`flex items-center gap-2 px-3 ${props.isCompact ? 'py-1' : 'pb-1'}`}>
      <span className="studio-overline shrink-0 whitespace-nowrap">{props.label}</span>
      <span aria-hidden className="flex-1 h-px bg-[var(--studio-hairline)]" />
    </div>
  )
}

function SidebarRow(props: {
  readonly leading: ReactNode
  readonly label: string
  readonly isActive: boolean
  readonly isCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly isSubRow?: boolean
  readonly testId?: string
  readonly onSelect: () => void
}): JSX.Element {
  const glideTransition = pickTransition(props.isReducedMotion, SPRING_GOSSAMER_GLIDE)
  const labelTransition = pickTransition(props.isReducedMotion, TRANSITION_LABEL_FADE)
  const horizontalPadClass = props.isSubRow ? 'px-2.5' : 'px-3'

  return (
    <StudioTooltip label={props.label} side="right" isEnabled={props.isCollapsed}>
      <button
        type="button"
        data-testid={props.testId}
        aria-label={props.label}
        aria-current={props.isActive ? 'page' : undefined}
        onClick={props.onSelect}
        className={`studio-press relative w-full h-8 ${horizontalPadClass} flex items-center gap-2.5 rounded-[var(--studio-radius-sm)] text-xs cursor-pointer ${
          props.isActive
            ? 'text-[var(--studio-accent-ink)] font-medium'
            : 'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'
        }`}
      >
        {props.isActive && (
          <motion.span
            layoutId={props.isReducedMotion ? undefined : NAV_PILL_LAYOUT_ID}
            transition={glideTransition}
            aria-hidden
            className="pointer-events-none absolute inset-0 flex items-center rounded-[var(--studio-radius-sm)] bg-[var(--studio-accent-soft)]"
          >
            <span className="ml-0.5 h-3.5 w-[1.5px] rounded-full bg-[linear-gradient(180deg,var(--studio-accent),var(--studio-pulse))]" />
          </motion.span>
        )}
        <span className="relative z-10 inline-flex w-4 h-4 items-center justify-center shrink-0">
          {props.leading}
        </span>
        <AnimatePresence initial={false}>
          {!props.isCollapsed && (
            <motion.span
              initial={{ opacity: 0, x: LABEL_SLIDE_OFFSET_PX }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: LABEL_SLIDE_OFFSET_PX }}
              transition={labelTransition}
              className="relative z-10 whitespace-nowrap truncate"
            >
              {props.label}
            </motion.span>
          )}
        </AnimatePresence>
      </button>
    </StudioTooltip>
  )
}

function SidebarHeader(props: {
  readonly isSidebarCollapsed: boolean
  readonly isReducedMotion: boolean
  readonly onToggleSidebar: () => void
}): JSX.Element {
  const labelTransition = pickTransition(props.isReducedMotion, TRANSITION_LABEL_FADE)
  const toggleLabel = props.isSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'
  return (
    <div
      className={`h-11 flex items-center studio-hairline-b shrink-0 ${
        props.isSidebarCollapsed ? 'justify-center px-2' : 'justify-between px-3'
      }`}
    >
      <AnimatePresence initial={false}>
        {!props.isSidebarCollapsed && (
          <motion.span
            initial={{ opacity: 0, x: LABEL_SLIDE_OFFSET_PX }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: LABEL_SLIDE_OFFSET_PX }}
            transition={labelTransition}
            className="pl-2 text-xs font-semibold tracking-wide whitespace-nowrap truncate text-[var(--studio-ink-primary)]"
          >
            {BRAND_LABEL}
          </motion.span>
        )}
      </AnimatePresence>
      <StudioTooltip label={toggleLabel} side="right">
        <StudioButton
          variant="ghost"
          size="md"
          isIconOnly
          icon={props.isSidebarCollapsed ? PanelLeftOpen : PanelLeftClose}
          data-testid="sidebar-toggle-btn"
          aria-label={toggleLabel}
          onClick={props.onToggleSidebar}
        />
      </StudioTooltip>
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
    <div className="ml-4 pl-2 border-l border-[var(--studio-hairline)] space-y-0.5">
      {props.shortcuts.map((shortcut) => {
        const ShortcutIcon = shortcut.icon
        return (
          <SidebarRow
            key={shortcut.id}
            leading={<ShortcutIcon className="w-3.5 h-3.5" />}
            label={shortcut.label}
            isActive={isMatchingPluginDetailRoute(
              props.activeRoute,
              shortcut.packageName,
              shortcut.tab,
            )}
            isCollapsed={false}
            isReducedMotion={props.isReducedMotion}
            isSubRow
            onSelect={() => props.onNavigatePlugin(shortcut.packageName, shortcut.tab)}
          />
        )
      })}
    </div>
  )
}

function ConfiguredPluginRow(props: {
  readonly plugin: ControlPlaneInstalledPluginSummary
  readonly activeRoute?: StudioRoute
  readonly hasMemory: boolean
  readonly isReducedMotion: boolean
  readonly onNavigatePlugin: (packageName: string, tab?: string) => void
}): JSX.Element {
  const { plugin } = props
  const defaultTabId = resolveDefaultTabId(plugin.packageName)
  const isPluginActive =
    isMatchingPluginDetailRoute(props.activeRoute, plugin.packageName) &&
    (props.activeRoute?.kind !== StudioRouteKind.PLUGIN_DETAIL ||
      props.activeRoute.tab === undefined ||
      props.activeRoute.tab === defaultTabId)
  const shortcuts = resolveVisiblePluginShortcuts(plugin, props.hasMemory)

  return (
    <div className="space-y-0.5">
      <SidebarRow
        leading={<LunarDiamondDot tone={resolvePluginStatusTone(plugin)} />}
        label={plugin.manifest.displayName || plugin.packageName}
        isActive={isPluginActive}
        isCollapsed={false}
        isReducedMotion={props.isReducedMotion}
        testId={`sidebar-plugin-${plugin.packageName}`}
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
    <div className="pt-2 studio-hairline-t space-y-2.5">
      <SidebarSectionHeading label="已装载插件" />
      {PLUGIN_CATEGORIES.map((category) => {
        const groupPlugins = props.configuredPlugins.filter(
          (plugin) => plugin.manifest.category === category.id,
        )
        if (groupPlugins.length === 0) return null
        return (
          <div key={category.id} className="space-y-0.5">
            <SidebarSectionHeading label={category.label} isCompact />
            {groupPlugins.map((plugin) => (
              <ConfiguredPluginRow
                key={plugin.packageName}
                plugin={plugin}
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
          {standaloneItems.map((navItem) => {
            const IconComponent = navItem.icon
            return (
              <SidebarRow
                key={navItem.id}
                leading={<IconComponent className="w-3.5 h-3.5" />}
                label={navItem.label}
                isActive={isNavItemActive(
                  navItem,
                  props.activePage,
                  props.activeRoute,
                  props.activeCustomNavPageId,
                )}
                isCollapsed={false}
                isReducedMotion={props.isReducedMotion}
                onSelect={() => props.onNavigateNavItem(navItem)}
              />
            )
          })}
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
  readonly onNavigateItem: (navItem: NavItemDefinition) => void
}): JSX.Element {
  return (
    <>
      {props.items.map((navItem) => {
        const IconComponent = navItem.icon
        return (
          <SidebarRow
            key={navItem.id}
            leading={<IconComponent className="w-4 h-4" />}
            label={navItem.label}
            isActive={isNavItemActive(
              navItem,
              props.activePage,
              props.activeRoute,
              props.activeCustomNavPageId,
            )}
            isCollapsed={props.isSidebarCollapsed}
            isReducedMotion={props.isReducedMotion}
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
  if (!props.isSidebarCollapsed && props.configuredPlugins.length > 0) {
    return (
      <ConfiguredPluginTreeSection
        configuredPlugins={props.configuredPlugins}
        dynamicNavPages={props.dynamicNavPages}
        activeRoute={props.activeRoute}
        activePage={props.activePage}
        activeCustomNavPageId={props.activeCustomNavPageId}
        hasMemory={props.hasMemory}
        isReducedMotion={props.isReducedMotion}
        onNavigatePlugin={props.onNavigatePlugin}
        onNavigateNavItem={props.onNavigateItem}
      />
    )
  }
  if (props.collapsedShortcutItems.length === 0) return null
  return (
    <div className="pt-2 studio-hairline-t space-y-0.5">
      {!props.isSidebarCollapsed && <SidebarSectionHeading label="功能模块" />}
      <SidebarNavGroup
        items={props.collapsedShortcutItems}
        activePage={props.activePage}
        activeRoute={props.activeRoute}
        activeCustomNavPageId={props.activeCustomNavPageId}
        isSidebarCollapsed={props.isSidebarCollapsed}
        isReducedMotion={props.isReducedMotion}
        onNavigateItem={props.onNavigateItem}
      />
    </div>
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

/**
 * Spring-animated left navigation rail hosting core routes, grouped plugin tree, and ops links.
 *
 * @param props - Active route, collapse state, plugin summaries, and navigation callbacks.
 * @returns Animated sidebar `<aside>` landmark.
 */
export function SidebarRail(props: SidebarRailProps): JSX.Element {
  const configuredPlugins = props.configuredPlugins ?? []
  const widthTransition = pickTransition(props.isReducedMotion, SPRING_WING_UNFOLD)
  const shouldShowExtensions = shouldShowExtensionsNavItem({
    configuredPlugins: props.configuredPlugins,
    manifestMcpApps: props.manifestMcpApps,
    hasMcpApps: props.hasMcpApps,
  })
  const opsNavItems = shouldShowExtensions
    ? SYSTEM_OPS_NAV_ITEMS
    : SYSTEM_OPS_NAV_ITEMS.filter((navItem) => navItem.targetPage !== StudioPage.EXTENSIONS)

  const handleNavigateItem = (navItem: NavItemDefinition): void => {
    if (props.onNavigateRoute && navItem.targetRoute !== undefined) {
      props.onNavigateRoute(navItem.targetRoute)
      return
    }
    if (navItem.customPageId !== undefined) {
      props.onSelectCustomNavPage?.(navItem.customPageId)
    } else if (navItem.targetPage !== undefined) {
      props.onSelectPage(navItem.targetPage)
    }
  }

  const handleNavigatePlugin = (packageName: string, tab?: string): void => {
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

  const collapsedShortcutItems = resolveCollapsedShortcutItems({
    configuredPlugins: props.configuredPlugins,
    dynamicNavPages: props.dynamicNavPages,
    hasMemory: props.hasMemory,
  })

  return (
    <motion.aside
      aria-label="主导航栏"
      initial={false}
      animate={{
        width: props.isSidebarCollapsed ? COLLAPSED_SIDEBAR_WIDTH_PX : EXPANDED_SIDEBAR_WIDTH_PX,
      }}
      transition={widthTransition}
      className="shrink-0 flex flex-col overflow-hidden bg-[var(--studio-chrome)] studio-hairline-r"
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
        <div className="pt-2 mt-2 studio-hairline-t">
          <SlotHost
            targetSlot={SLOT_NAV_SIDEBAR}
            kind={SlotKind.LIST}
            context={ROOT_SLOT_CONTEXT}
          />
        </div>
      </nav>
      <div className="shrink-0 py-2 px-2 studio-hairline-t space-y-0.5">
        {!props.isSidebarCollapsed && <SidebarSectionHeading label="系统运维" />}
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
