import type {
  ControlPlaneConfigPatchResult,
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import type { LunarTone, StudioBadgeTone } from '../../components/ui/index.ts'
import {
  APP_TAB_PREFIX,
  canPluginHaveScopeTab,
  getPluginSubShortcuts,
  PLUGIN_PACKAGE_LLM,
  PLUGIN_PACKAGE_MCP,
  PLUGIN_PACKAGE_MEMORY,
  PLUGIN_PACKAGE_RUNTIME,
  PLUGIN_PACKAGE_SUPER_AGENT,
  resolveDefaultTabId,
  SCOPE_TAB_LABEL,
  TAB_CONFIG,
  TAB_INSPECTOR,
  TAB_LLM_MODELS,
  TAB_SCOPE,
  TAB_SUPER_AGENT_TOWER,
} from '../../lib/plugin-workbench-tabs.ts'
import { isPluginIdMatchingPackage } from '../../lib/router.ts'

export { APP_TAB_PREFIX }

/** Indentation applied when serializing plugin config JSON drafts. */
export const JSON_INDENT_SPACES = 2

const INITIAL_DUPLICATE_SUFFIX = 2
const DEFAULT_ENTRY_ID_FALLBACK = 'plugin'
const OFFICIAL_PACKAGE_PREFIX_RE = /^@elysia-ai\/plugin-/
const SCOPED_COMMUNITY_PREFIX_RE = /^@[^/]+\/elysia-ai-plugin-/
const UNSCOPED_COMMUNITY_PREFIX_RE = /^elysia-ai-plugin-/
const NON_ID_CHARS_RE = /[^a-zA-Z0-9._:-]+/g
const EDGE_HYPHENS_RE = /^-+|-+$/g
const DEFAULT_SLOT_ORDER = Number.MAX_SAFE_INTEGER

const CONFIG_TAB_LABEL = '插件配置'
const RUNTIME_CONFIG_TAB_LABEL = '基础配置'
const MCP_INSPECTOR_TAB_LABEL = 'MCP 服务与工具检查器'
const LLM_MODELS_TAB_LABEL = '可用模型'
const SUPER_AGENT_TOWER_TAB_LABEL = '自治控制塔'
const FALLBACK_IMPACT_LABEL = '变更已计算'
const DISABLED_STATUS_LABEL = '已停用'
const STARTING_STATUS_LABEL = '启动中'

const IMPACT_LEVEL_LABEL: Readonly<Record<string, string>> = {
  L0: '立即生效',
  L1: '将重新加载此插件',
  L2: '需要重启服务',
}

const ENTRY_STATUS_META: Readonly<
  Record<
    ControlPlanePluginEntryView['status'],
    { readonly label: string; readonly tone: LunarTone }
  >
> = {
  active: { label: '运行中', tone: 'ok' },
  failed: { label: '异常', tone: 'danger' },
  pending: { label: STARTING_STATUS_LABEL, tone: 'warn' },
  loading: { label: STARTING_STATUS_LABEL, tone: 'warn' },
  unloading: { label: DISABLED_STATUS_LABEL, tone: 'idle' },
  disposed: { label: DISABLED_STATUS_LABEL, tone: 'idle' },
}

const BADGE_TONE_BY_LUNAR_TONE: Readonly<Record<LunarTone, StudioBadgeTone>> = {
  ok: 'ok',
  warn: 'warn',
  danger: 'danger',
  accent: 'accent',
  pulse: 'accent',
  idle: 'neutral',
}

const SCOPE_TAB_DESCRIPTOR: WorkbenchTabDescriptor = {
  id: TAB_SCOPE,
  label: SCOPE_TAB_LABEL,
}

interface BuiltinPluginTabLayout {
  readonly primaryTab: WorkbenchTabDescriptor
  readonly shouldIncludeScopeTab: boolean
}

const BUILTIN_PLUGIN_TAB_LAYOUTS: Readonly<Record<string, BuiltinPluginTabLayout>> = {
  [PLUGIN_PACKAGE_RUNTIME]: {
    primaryTab: { id: TAB_CONFIG, label: RUNTIME_CONFIG_TAB_LABEL },
    shouldIncludeScopeTab: false,
  },
  [PLUGIN_PACKAGE_MCP]: {
    primaryTab: { id: TAB_INSPECTOR, label: MCP_INSPECTOR_TAB_LABEL },
    shouldIncludeScopeTab: true,
  },
  [PLUGIN_PACKAGE_MEMORY]: {
    primaryTab: { id: TAB_CONFIG, label: CONFIG_TAB_LABEL },
    shouldIncludeScopeTab: true,
  },
  [PLUGIN_PACKAGE_LLM]: {
    primaryTab: { id: TAB_LLM_MODELS, label: LLM_MODELS_TAB_LABEL },
    shouldIncludeScopeTab: false,
  },
  [PLUGIN_PACKAGE_SUPER_AGENT]: {
    primaryTab: { id: TAB_SUPER_AGENT_TOWER, label: SUPER_AGENT_TOWER_TAB_LABEL },
    shouldIncludeScopeTab: false,
  },
}

/** Descriptor for a rendered workbench tab. */
export interface WorkbenchTabDescriptor {
  readonly id: string
  readonly label: string
  readonly mcpApp?: McpAppManifestEntry
}

/** Dry-run or applied config patch impact banner state. */
export interface PreviewImpactState {
  readonly result: ControlPlaneConfigPatchResult
  readonly isApplied: boolean
}

/** Resolved MCP App metadata paired with optional slot title/order overrides. */
export interface PluginWorkspaceApp {
  readonly app: McpAppManifestEntry
  readonly title: string
  readonly order: number
}

/** Map a {@link LunarTone} status indicator into its matching {@link StudioBadgeTone}. */
export function resolveBadgeTone(tone: LunarTone): StudioBadgeTone {
  return BADGE_TONE_BY_LUNAR_TONE[tone]
}

/** Translate a backend config reload tier into plain user-facing wording. */
export function resolveImpactLevelLabel(level: string): string {
  return IMPACT_LEVEL_LABEL[level] ?? FALLBACK_IMPACT_LABEL
}

/** Resolve the status label and dot tone for a plugin entry instance. */
export function resolveEntryStatusMeta(entry: ControlPlanePluginEntryView): {
  readonly label: string
  readonly tone: LunarTone
} {
  if (!entry.enabled) return { label: DISABLED_STATUS_LABEL, tone: 'idle' }
  return ENTRY_STATUS_META[entry.status]
}

/** Suggest a unique entry ID derived from a plugin package name and existing instance IDs. */
export function deriveSuggestedEntryId(
  packageName: string,
  existingIds: readonly string[],
): string {
  const baseEntryId =
    packageName
      .replace(OFFICIAL_PACKAGE_PREFIX_RE, '')
      .replace(SCOPED_COMMUNITY_PREFIX_RE, '')
      .replace(UNSCOPED_COMMUNITY_PREFIX_RE, '')
      .replace(NON_ID_CHARS_RE, '-')
      .replace(EDGE_HYPHENS_RE, '') || DEFAULT_ENTRY_ID_FALLBACK
  if (!existingIds.includes(baseEntryId)) return baseEntryId
  let suffix = INITIAL_DUPLICATE_SUFFIX
  while (existingIds.includes(`${baseEntryId}-${String(suffix)}`)) suffix += 1
  return `${baseEntryId}-${String(suffix)}`
}

/** Find and order sandboxed workspace MCP Apps owned by the active plugin package. */
export function resolvePluginWorkspaceApps(
  detail: PluginsGetDetailOutput,
  mcpApps: readonly McpAppManifestEntry[] | undefined,
  slots: readonly WebuiSlotRegistration[] | undefined,
): readonly PluginWorkspaceApp[] {
  if (!mcpApps || mcpApps.length === 0) return []
  const workspaceApps = mcpApps
    .filter(
      (app) =>
        isPluginIdMatchingPackage(app.pluginId, detail.packageName) &&
        app.entryUrl !== detail.customConfigEntryUrl,
    )
    .map((app) => {
      const slot = slots?.find(
        (slotEntry) =>
          slotEntry.mcpAppId === app.appId &&
          isPluginIdMatchingPackage(slotEntry.pluginId, detail.packageName),
      )
      return {
        app,
        title: slot?.title || app.title,
        order: slot?.order ?? DEFAULT_SLOT_ORDER,
      }
    })
  workspaceApps.sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order
    return left.app.appId.localeCompare(right.app.appId)
  })
  return workspaceApps
}

function toShortcutTabDescriptors(packageName: string): readonly WorkbenchTabDescriptor[] {
  return getPluginSubShortcuts(packageName).map((shortcut) => ({
    id: shortcut.tab,
    label: shortcut.label,
  }))
}

function toWorkspaceAppTabDescriptor(workspaceApp: PluginWorkspaceApp): WorkbenchTabDescriptor {
  return {
    id: `${APP_TAB_PREFIX}${workspaceApp.app.appId}`,
    label: workspaceApp.title,
    mcpApp: workspaceApp.app,
  }
}

/** Build the ordered workbench tab strip model for a plugin detail view. */
export function buildWorkbenchTabs(
  detail: PluginsGetDetailOutput,
  selectedEntry: ControlPlanePluginEntryView | null,
  workspaceApps: readonly PluginWorkspaceApp[],
): { readonly tabs: readonly WorkbenchTabDescriptor[]; readonly defaultTabId: string } {
  const hasScopeTab = canPluginHaveScopeTab({
    packageName: detail.packageName,
    category: detail.manifest.category,
    hasConfiguredEntry: selectedEntry !== null,
    hasEntryFilter: Boolean(selectedEntry?.filter),
  })
  const optionalScopeTabs = hasScopeTab ? [SCOPE_TAB_DESCRIPTOR] : []
  const defaultTabId = resolveDefaultTabId(detail.packageName)
  const builtinLayout = BUILTIN_PLUGIN_TAB_LAYOUTS[detail.packageName]

  if (builtinLayout !== undefined) {
    return {
      defaultTabId,
      tabs: [
        builtinLayout.primaryTab,
        ...toShortcutTabDescriptors(detail.packageName),
        ...(builtinLayout.shouldIncludeScopeTab ? optionalScopeTabs : []),
      ],
    }
  }

  return {
    defaultTabId,
    tabs: [
      { id: TAB_CONFIG, label: CONFIG_TAB_LABEL },
      ...optionalScopeTabs,
      ...workspaceApps.map(toWorkspaceAppTabDescriptor),
    ],
  }
}
