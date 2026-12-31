import type { UiGroupSpec } from '@elysia-ai/kernel'
import { z } from 'zod'

/** Default sensitive relative path patterns blocked across all approval modes. */
export const DEFAULT_HARNESS_DENIED_PATHS: readonly string[] = Object.freeze([
  'data/secrets.json',
  '.env',
  '.env.local',
  '.ssh',
  'id_rsa',
  'id_ed25519',
])

/** Default shell foreground timeout in milliseconds (30s). */
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000
/** Minimum allowed shell foreground timeout in milliseconds (1s). */
export const MIN_SHELL_TIMEOUT_MS = 1_000
/** Maximum allowed shell foreground timeout in milliseconds (10m). */
export const MAX_SHELL_TIMEOUT_MS = 600_000

/** Default maximum number of web search results returned per query. */
export const DEFAULT_WEB_SEARCH_MAX_RESULTS = 8
/** Minimum allowed web search result count per query. */
export const MIN_WEB_SEARCH_MAX_RESULTS = 1
/** Maximum allowed web search result count per query. */
export const MAX_WEB_SEARCH_MAX_RESULTS = 20

const WINDOWS_SHELL_PREFERENCES = ['auto', 'pwsh', 'bash', 'powershell'] as const
const DEFAULT_WINDOWS_SHELL_PREFERENCE = 'auto' as const
const WEB_SEARCH_PROVIDERS = ['duckduckgo', 'searxng', 'tavily', 'brave'] as const
const DEFAULT_WEB_SEARCH_PROVIDER = 'duckduckgo' as const

const GROUP_WORKSPACE = 'workspace' as const
const GROUP_SHELL = 'shell' as const
const GROUP_WEB_SEARCH = 'webSearch' as const
const RELOAD_TIER_L1 = 'L1' as const

/** Declarative WebUI grouping metadata for the harness plugin configuration form. */
export const HARNESS_CONFIG_UI_GROUPS: readonly UiGroupSpec[] = Object.freeze([
  {
    id: GROUP_WORKSPACE,
    title: '工作区与文件安全',
    description: '配置允许访问的根目录、越界审批策略、敏感文件黑名单与先读后写守卫。',
    icon: 'folder-lock',
    order: 1,
  },
  {
    id: GROUP_SHELL,
    title: '持久目录终端',
    description: '配置跨平台 Shell 选择、默认执行超时以及超时自动转后台行为。',
    icon: 'terminal',
    order: 2,
  },
  {
    id: GROUP_WEB_SEARCH,
    title: '联网搜索',
    description: '配置联网搜索后端服务、端点与结果数量上限。',
    icon: 'globe',
    order: 3,
  },
])

/** Supported Windows shell selection strategies. */
export const WindowsShellPreferenceSchema = z.enum(WINDOWS_SHELL_PREFERENCES)

/** Type union of {@link WindowsShellPreferenceSchema}. */
export type WindowsShellPreference = z.infer<typeof WindowsShellPreferenceSchema>

/** Supported web search provider identifiers. */
export const WebSearchProviderSchema = z.enum(WEB_SEARCH_PROVIDERS)

/** Type union of {@link WebSearchProviderSchema}. */
export type WebSearchProvider = z.infer<typeof WebSearchProviderSchema>

/** Shell tool configuration section schema. */
export const HarnessShellConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({
      title: '启用终端工具',
      description: '是否注册跨平台持久目录 Shell 工具与后台作业管理工具。',
      group: GROUP_SHELL,
      order: 1,
      reloadTier: RELOAD_TIER_L1,
    }),
    preferredWindowsShell: WindowsShellPreferenceSchema.default(
      DEFAULT_WINDOWS_SHELL_PREFERENCE,
    ).meta({
      title: 'Windows 默认 Shell',
      description: 'auto 按 pwsh -> powershell -> Git bash 顺序探测；也可固定指定具体 Shell 方言。',
      group: GROUP_SHELL,
      order: 2,
      reloadTier: RELOAD_TIER_L1,
    }),
    defaultTimeoutMs: z
      .number()
      .int()
      .min(MIN_SHELL_TIMEOUT_MS)
      .max(MAX_SHELL_TIMEOUT_MS)
      .default(DEFAULT_SHELL_TIMEOUT_MS)
      .meta({
        title: '默认超时时间（毫秒）',
        description: '前台命令默认等待超时时间，范围 1,000 至 600,000 毫秒。',
        group: GROUP_SHELL,
        order: 3,
        reloadTier: RELOAD_TIER_L1,
      }),
    promoteOnTimeout: z.boolean().default(true).meta({
      title: '超时自动转后台',
      description: '前台命令超时后保留进程并转入后台任务管理器，避免丢失构建或测试进度。',
      group: GROUP_SHELL,
      order: 4,
      reloadTier: RELOAD_TIER_L1,
    }),
  })
  .strict()

/** Parsed shell configuration inferred from {@link HarnessShellConfigSchema}. */
export type HarnessShellConfig = z.infer<typeof HarnessShellConfigSchema>

/** Web search tool configuration section schema. */
export const HarnessWebSearchConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({
      title: '启用联网搜索',
      description: '是否注册 web_search 联网搜索工具。',
      group: GROUP_WEB_SEARCH,
      order: 1,
      reloadTier: RELOAD_TIER_L1,
    }),
    provider: WebSearchProviderSchema.default(DEFAULT_WEB_SEARCH_PROVIDER).meta({
      title: '搜索提供方',
      description: '选择 DuckDuckGo Lite、SearXNG、Tavily 或 Brave Search 后端。',
      group: GROUP_WEB_SEARCH,
      order: 2,
      reloadTier: RELOAD_TIER_L1,
    }),
    endpointUrl: z.string().optional().meta({
      title: '自定义端点地址',
      description: 'SearXNG 实例基础地址或自定义搜索 API 端点（必须是公网 HTTP/HTTPS 地址）。',
      group: GROUP_WEB_SEARCH,
      order: 3,
      reloadTier: RELOAD_TIER_L1,
    }),
    apiKey: z.string().optional().meta({
      title: 'API 密钥',
      description: 'Tavily 或 Brave Search 所需的访问密钥（脱敏存储）。',
      group: GROUP_WEB_SEARCH,
      order: 4,
      secret: true,
      reloadTier: RELOAD_TIER_L1,
    }),
    maxResults: z
      .number()
      .int()
      .min(MIN_WEB_SEARCH_MAX_RESULTS)
      .max(MAX_WEB_SEARCH_MAX_RESULTS)
      .default(DEFAULT_WEB_SEARCH_MAX_RESULTS)
      .meta({
        title: '最大结果数',
        description: '单次搜索默认返回的结果条数上限（1 至 20）。',
        group: GROUP_WEB_SEARCH,
        order: 5,
        reloadTier: RELOAD_TIER_L1,
      }),
  })
  .strict()

/** Parsed web search configuration inferred from {@link HarnessWebSearchConfigSchema}. */
export type HarnessWebSearchConfig = z.infer<typeof HarnessWebSearchConfigSchema>

/**
 * Authoritative Zod v4 configuration schema for `@elysia-ai/plugin-harness`.
 */
export const HarnessPluginConfigSchema = z
  .object({
    workspaceRoots: z.array(z.string()).default([]).meta({
      title: '工作区根目录',
      description: '允许直接访问的工作区目录列表；留空时默认使用宿主运行根目录或当前工作目录。',
      group: GROUP_WORKSPACE,
      order: 1,
      reloadTier: RELOAD_TIER_L1,
    }),
    allowOutsideWorkspaceWithApproval: z.boolean().default(true).meta({
      title: '越界访问需审批',
      description: '开启后访问工作区之外的路径将升级为人工审批；关闭则直接拒绝。',
      group: GROUP_WORKSPACE,
      order: 2,
      reloadTier: RELOAD_TIER_L1,
    }),
    deniedPaths: z
      .array(z.string())
      .default([...DEFAULT_HARNESS_DENIED_PATHS])
      .meta({
        title: '敏感路径黑名单',
        description: '匹配到的文件名或子路径将在所有审批模式下硬性拒绝，即使处于完全控制模式。',
        group: GROUP_WORKSPACE,
        order: 3,
        reloadTier: RELOAD_TIER_L1,
      }),
    enforceReadBeforeWrite: z.boolean().default(true).meta({
      title: '强制先读后写',
      description: '覆写或编辑已存在文件前必须在本会话中读取过该文件，且磁盘版本未发生变化。',
      group: GROUP_WORKSPACE,
      order: 4,
      reloadTier: RELOAD_TIER_L1,
    }),
    shell: HarnessShellConfigSchema.prefault({}),
    webSearch: HarnessWebSearchConfigSchema.prefault({}),
  })
  .strict()
  .meta({
    title: '本机工作区与终端 Harness',
    description: '管理本机文件工具、终端进程与联网搜索的安全边界与运行策略。',
    uiGroups: [...HARNESS_CONFIG_UI_GROUPS],
  })

/** Parsed plugin configuration inferred from {@link HarnessPluginConfigSchema}. */
export type HarnessPluginConfig = z.infer<typeof HarnessPluginConfigSchema>
