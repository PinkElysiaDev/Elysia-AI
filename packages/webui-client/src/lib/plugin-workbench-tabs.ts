import {
  Brain,
  Clock,
  FileCode2,
  Filter,
  Network,
  Server,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import type { ComponentType } from 'react'

/** Canonical package name of the core runtime & message-bus plugin. */
export const PLUGIN_PACKAGE_RUNTIME = '@elysia-ai/plugin-runtime'

/** Canonical package name of the long-term memory plugin. */
export const PLUGIN_PACKAGE_MEMORY = '@elysia-ai/plugin-memory'

/** Canonical package name of the MCP bridge plugin. */
export const PLUGIN_PACKAGE_MCP = '@elysia-ai/plugin-mcp'

/** Canonical package name of the unified LLM protocol gateway plugin. */
export const PLUGIN_PACKAGE_LLM = '@elysia-ai/plugin-llm'

/** Canonical package name of the Harness coding/interaction toolpack plugin. */
export const PLUGIN_PACKAGE_HARNESS = '@elysia-ai/plugin-harness'

/** Canonical package name of the Super Agent autonomous control tower plugin. */
export const PLUGIN_PACKAGE_SUPER_AGENT = '@elysia-ai/plugin-super-agent'

const PLUGIN_PACKAGE_WEBUI = '@elysia-ai/plugin-webui'
const PLUGIN_PACKAGE_DATABASE = '@elysia-ai/plugin-database'
const PLUGIN_PACKAGE_AGENT = '@elysia-ai/plugin-agent'
const LLM_PLUGIN_CATEGORY = 'llm'
const EMPTY_SUB_SHORTCUTS: readonly SubShortcutDefinition[] = []

/** Label shared by the workbench tab and sidebar sub-shortcut for scope & filter settings. */
export const SCOPE_TAB_LABEL = '生效范围与过滤'

/** Tab ID prefix reserved for plugin-owned sandboxed MCP App tabs. */
export const APP_TAB_PREFIX = 'app:'

/** Infrastructure plugin packages excluded from per-channel scope filtering by default. */
export const INFRASTRUCTURE_PLUGIN_PACKAGES: ReadonlySet<string> = new Set([
  PLUGIN_PACKAGE_WEBUI,
  PLUGIN_PACKAGE_DATABASE,
  PLUGIN_PACKAGE_RUNTIME,
  PLUGIN_PACKAGE_AGENT,
  PLUGIN_PACKAGE_HARNESS,
  PLUGIN_PACKAGE_SUPER_AGENT,
])

/** Default workbench tab ID for standard configuration views. */
export const TAB_CONFIG = 'config'

/** Workbench tab ID for per-instance scope & filter settings. */
export const TAB_SCOPE = 'scope'

/** Workbench tab ID for message filter rules (`plugin-runtime`). */
export const TAB_FILTERS = 'filters'

/** Workbench tab ID for capability permission matrix (`plugin-runtime`). */
export const TAB_PERMISSIONS = 'permissions'

/** Workbench tab ID for channel & bot routing (`plugin-runtime`). */
export const TAB_CHANNELS = 'channels'

/** Workbench tab ID for the MCP server & tool inspector (`plugin-mcp`). */
export const TAB_INSPECTOR = 'inspector'

/** Workbench tab ID for the long-term memory browser (`plugin-memory`). */
export const TAB_MEMORY = 'memory'

/** Workbench tab ID for the available models overview (`plugin-llm`). */
export const TAB_LLM_MODELS = 'models'

/** Workbench tab ID for the model sources manager (`plugin-llm`). */
export const TAB_LLM_SOURCES = 'sources'

/** Workbench tab ID for the custom protocol designer (`plugin-llm`). */
export const TAB_LLM_PROTOCOLS = 'protocols'

/** Workbench tab ID for the Super Agent control tower (`plugin-super-agent`). */
export const TAB_SUPER_AGENT_TOWER = 'tower'

/** Workbench tab ID for Super Agent scheduled and event automations (`plugin-super-agent`). */
export const TAB_SUPER_AGENT_AUTOMATIONS = 'automations'

/** Sidebar child shortcut targeting a dedicated sub-tab inside a plugin workbench. */
export interface SubShortcutDefinition {
  /** Stable unique identifier used as React list key. */
  readonly id: string
  /** Localized label shown in the sidebar and page header. */
  readonly label: string
  /** Leading icon component rendered in the sidebar row. */
  readonly icon: ComponentType<{ className?: string }>
  /** Canonical npm package name owning the target workbench. */
  readonly packageName: string
  /** Target workbench tab ID (`?tab=<id>`). */
  readonly tab: string
  /** Optional legacy top-level route slug mapped to this sub-tab. */
  readonly legacyPageId?: 'filters' | 'permissions' | 'channels' | 'memory'
}

const DEFAULT_TAB_BY_PACKAGE: Readonly<Record<string, string>> = {
  [PLUGIN_PACKAGE_MCP]: TAB_INSPECTOR,
  [PLUGIN_PACKAGE_LLM]: TAB_LLM_MODELS,
  [PLUGIN_PACKAGE_SUPER_AGENT]: TAB_SUPER_AGENT_TOWER,
}

/**
 * Data-driven registry of sidebar sub-shortcuts grouped by canonical plugin package name.
 * Adding a multi-subpage plugin only requires updating this map, {@link DEFAULT_TAB_BY_PACKAGE},
 * and the workbench tab content switch.
 */
export const PLUGIN_SUB_SHORTCUTS: Readonly<Record<string, readonly SubShortcutDefinition[]>> = {
  [PLUGIN_PACKAGE_RUNTIME]: [
    {
      id: 'runtime-filters',
      label: '过滤器规则',
      icon: Filter,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: TAB_FILTERS,
      legacyPageId: 'filters',
    },
    {
      id: 'runtime-permissions',
      label: '权限矩阵',
      icon: ShieldCheck,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: TAB_PERMISSIONS,
      legacyPageId: 'permissions',
    },
    {
      id: 'runtime-channels',
      label: '频道与路由',
      icon: Network,
      packageName: PLUGIN_PACKAGE_RUNTIME,
      tab: TAB_CHANNELS,
      legacyPageId: 'channels',
    },
  ],
  [PLUGIN_PACKAGE_MEMORY]: [
    {
      id: 'memory-browser',
      label: '记忆浏览器',
      icon: Brain,
      packageName: PLUGIN_PACKAGE_MEMORY,
      tab: TAB_MEMORY,
      legacyPageId: 'memory',
    },
  ],
  [PLUGIN_PACKAGE_MCP]: [
    {
      id: 'mcp-config',
      label: '服务连接配置',
      icon: SlidersHorizontal,
      packageName: PLUGIN_PACKAGE_MCP,
      tab: TAB_CONFIG,
    },
  ],
  [PLUGIN_PACKAGE_LLM]: [
    {
      id: 'llm-sources',
      label: '模型源',
      icon: Server,
      packageName: PLUGIN_PACKAGE_LLM,
      tab: TAB_LLM_SOURCES,
    },
    {
      id: 'llm-protocols',
      label: '协议设计器',
      icon: FileCode2,
      packageName: PLUGIN_PACKAGE_LLM,
      tab: TAB_LLM_PROTOCOLS,
    },
  ],
  [PLUGIN_PACKAGE_SUPER_AGENT]: [
    {
      id: 'super-agent-automations',
      label: '定时与事件自动化',
      icon: Clock,
      packageName: PLUGIN_PACKAGE_SUPER_AGENT,
      tab: TAB_SUPER_AGENT_AUTOMATIONS,
    },
    {
      id: 'super-agent-config',
      label: '基础配置',
      icon: SlidersHorizontal,
      packageName: PLUGIN_PACKAGE_SUPER_AGENT,
      tab: TAB_CONFIG,
    },
  ],
}

/**
 * Resolve the default workbench tab ID for a plugin when no `?tab=` query parameter is set.
 *
 * @param packageName - Canonical plugin package name.
 * @returns Default tab identifier (`'inspector'` for `@elysia-ai/plugin-mcp`, `'models'` for `@elysia-ai/plugin-llm`, `'tower'` for `@elysia-ai/plugin-super-agent`, otherwise `'config'`).
 */
export function resolveDefaultTabId(packageName: string): string {
  return DEFAULT_TAB_BY_PACKAGE[packageName] ?? TAB_CONFIG
}

/**
 * Return the sidebar child shortcuts registered for a plugin package.
 *
 * @param packageName - Canonical plugin package name.
 * @returns Ordered sub-shortcut definitions, or an empty array when none are registered.
 */
export function getPluginSubShortcuts(packageName: string): readonly SubShortcutDefinition[] {
  return PLUGIN_SUB_SHORTCUTS[packageName] ?? EMPTY_SUB_SHORTCUTS
}

/**
 * Determine whether a plugin qualifies for the per-instance `生效范围与过滤` tab and sidebar row.
 *
 * @param params - Plugin package identity, category, and entry configuration state.
 * @returns `true` when the scope tab should be exposed for this plugin.
 */
export function canPluginHaveScopeTab(params: {
  readonly packageName: string
  readonly category: string
  readonly hasConfiguredEntry: boolean
  readonly hasEntryFilter?: boolean
}): boolean {
  if (!params.hasConfiguredEntry || INFRASTRUCTURE_PLUGIN_PACKAGES.has(params.packageName)) {
    return false
  }
  return params.category !== LLM_PLUGIN_CATEGORY || Boolean(params.hasEntryFilter)
}

/**
 * Build the sidebar sub-shortcut descriptor for a plugin's `生效范围与过滤` workbench tab.
 *
 * @param packageName - Canonical plugin package name.
 * @returns Sub-shortcut pointing to `?tab=scope`.
 */
export function createScopeSubShortcut(packageName: string): SubShortcutDefinition {
  return {
    id: `${packageName}-scope`,
    label: SCOPE_TAB_LABEL,
    icon: Filter,
    packageName,
    tab: TAB_SCOPE,
  }
}

/**
 * Look up a sub-shortcut matching a plugin package and tab identifier.
 *
 * @param packageName - Canonical plugin package name.
 * @param tabId - Active workbench tab ID.
 * @returns Matching {@link SubShortcutDefinition}, or `undefined`.
 */
export function findPluginSubShortcut(
  packageName: string,
  tabId: string | undefined,
): SubShortcutDefinition | undefined {
  if (!tabId) return undefined
  const matchedShortcut = getPluginSubShortcuts(packageName).find(
    (shortcut) => shortcut.tab === tabId,
  )
  if (matchedShortcut) return matchedShortcut
  if (tabId === TAB_SCOPE && !INFRASTRUCTURE_PLUGIN_PACKAGES.has(packageName)) {
    return createScopeSubShortcut(packageName)
  }
  return undefined
}
