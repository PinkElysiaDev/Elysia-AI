import type {
  ControlPlaneConfigPatchResult,
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import type { LunarTone, StudioBadgeTone } from '../../components/ui/index.ts'
import {
  PLUGIN_PACKAGE_LLM,
  PLUGIN_PACKAGE_MCP,
  PLUGIN_PACKAGE_MEMORY,
  PLUGIN_PACKAGE_RUNTIME,
  resolveDefaultTabId,
  TAB_CHANNELS,
  TAB_CONFIG,
  TAB_FILTERS,
  TAB_INSPECTOR,
  TAB_LLM_MODELS,
  TAB_LLM_PROTOCOLS,
  TAB_LLM_SOURCES,
  TAB_MEMORY,
  TAB_PERMISSIONS,
  TAB_SCOPE,
} from '../../lib/plugin-workbench-tabs.ts'
import { isPluginIdMatchingPackage } from '../../lib/router.ts'

/** Indentation applied when serializing plugin config JSON drafts. */
export const JSON_INDENT_SPACES = 2

/** Tab ID prefix reserved for plugin-owned sandboxed MCP App tabs. */
export const APP_TAB_PREFIX = 'app:'

const INITIAL_DUPLICATE_SUFFIX = 2
const DEFAULT_ENTRY_ID_FALLBACK = 'plugin'
const OFFICIAL_PACKAGE_PREFIX_RE = /^@elysia-ai\/plugin-/
const SCOPED_COMMUNITY_PREFIX_RE = /^@[^/]+\/elysia-ai-plugin-/
const UNSCOPED_COMMUNITY_PREFIX_RE = /^elysia-ai-plugin-/
const NON_ID_CHARS_RE = /[^a-zA-Z0-9._:-]+/g
const EDGE_HYPHENS_RE = /^-+|-+$/g
const DEFAULT_SLOT_ORDER = Number.MAX_SAFE_INTEGER

const CONFIG_TAB_LABEL = '插件配置'
const SCOPE_TAB_LABEL = '生效范围与过滤'
const FALLBACK_IMPACT_LABEL = '变更已计算'
const DISABLED_STATUS_LABEL = '已停用'
const STARTING_STATUS_LABEL = '启动中'

const INFRASTRUCTURE_PLUGIN_PACKAGES: ReadonlySet<string> = new Set([
  '@elysia-ai/plugin-webui',
  '@elysia-ai/plugin-database',
  PLUGIN_PACKAGE_RUNTIME,
  '@elysia-ai/plugin-agent',
  '@elysia-ai/plugin-bot-agent',
])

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
  const base =
    packageName
      .replace(OFFICIAL_PACKAGE_PREFIX_RE, '')
      .replace(SCOPED_COMMUNITY_PREFIX_RE, '')
      .replace(UNSCOPED_COMMUNITY_PREFIX_RE, '')
      .replace(NON_ID_CHARS_RE, '-')
      .replace(EDGE_HYPHENS_RE, '') || DEFAULT_ENTRY_ID_FALLBACK
  if (!existingIds.includes(base)) return base
  let suffix = INITIAL_DUPLICATE_SUFFIX
  while (existingIds.includes(`${base}-${String(suffix)}`)) suffix += 1
  return `${base}-${String(suffix)}`
}

function shouldShowScopeTab(
  detail: PluginsGetDetailOutput,
  selectedEntry: ControlPlanePluginEntryView | null,
): boolean {
  if (selectedEntry === null) return false
  if (INFRASTRUCTURE_PLUGIN_PACKAGES.has(detail.packageName)) return false
  return detail.manifest.category !== 'llm' || Boolean(selectedEntry.filter)
}

/** Find and order sandboxed workspace MCP Apps owned by the active plugin package. */
export function resolvePluginWorkspaceApps(
  detail: PluginsGetDetailOutput,
  mcpApps: readonly McpAppManifestEntry[] | undefined,
  slots: readonly WebuiSlotRegistration[] | undefined,
): readonly PluginWorkspaceApp[] {
  if (!mcpApps || mcpApps.length === 0) return []
  const matched = mcpApps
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
  matched.sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order
    return left.app.appId.localeCompare(right.app.appId)
  })
  return matched
}

/** Build the ordered workbench tab strip model for a plugin detail view. */
export function buildWorkbenchTabs(
  detail: PluginsGetDetailOutput,
  selectedEntry: ControlPlanePluginEntryView | null,
  workspaceApps: readonly PluginWorkspaceApp[],
): { readonly tabs: readonly WorkbenchTabDescriptor[]; readonly defaultTabId: string } {
  const optionalScopeTabs = selectedEntry !== null ? [SCOPE_TAB_DESCRIPTOR] : []
  const defaultTabId = resolveDefaultTabId(detail.packageName)
  if (detail.packageName === PLUGIN_PACKAGE_RUNTIME) {
    return {
      defaultTabId,
      tabs: [
        { id: TAB_CONFIG, label: '基础配置' },
        { id: TAB_FILTERS, label: '过滤器规则' },
        { id: TAB_PERMISSIONS, label: '权限矩阵' },
        { id: TAB_CHANNELS, label: '频道与路由' },
      ],
    }
  }
  if (detail.packageName === PLUGIN_PACKAGE_MCP) {
    return {
      defaultTabId,
      tabs: [
        { id: TAB_INSPECTOR, label: 'MCP 服务与工具检查器' },
        { id: TAB_CONFIG, label: '服务连接配置' },
        ...optionalScopeTabs,
      ],
    }
  }
  if (detail.packageName === PLUGIN_PACKAGE_MEMORY) {
    return {
      defaultTabId,
      tabs: [
        { id: TAB_CONFIG, label: CONFIG_TAB_LABEL },
        { id: TAB_MEMORY, label: '记忆浏览器' },
        ...optionalScopeTabs,
      ],
    }
  }
  if (detail.packageName === PLUGIN_PACKAGE_LLM) {
    return {
      defaultTabId,
      tabs: [
        { id: TAB_LLM_MODELS, label: '可用模型' },
        { id: TAB_LLM_SOURCES, label: '模型源' },
        { id: TAB_LLM_PROTOCOLS, label: '协议设计器' },
      ],
    }
  }
  if (workspaceApps.length > 0) {
    return {
      defaultTabId,
      tabs: [
        { id: TAB_CONFIG, label: CONFIG_TAB_LABEL },
        ...optionalScopeTabs,
        ...workspaceApps.map((workspaceApp) => ({
          id: `${APP_TAB_PREFIX}${workspaceApp.app.appId}`,
          label: workspaceApp.title,
          mcpApp: workspaceApp.app,
        })),
      ],
    }
  }
  return {
    defaultTabId,
    tabs: shouldShowScopeTab(detail, selectedEntry)
      ? [{ id: TAB_CONFIG, label: CONFIG_TAB_LABEL }, SCOPE_TAB_DESCRIPTOR]
      : [{ id: TAB_CONFIG, label: CONFIG_TAB_LABEL }],
  }
}
