import type { ControlPlanePluginCategory } from '@elysia-ai/webui/contracts'
import { Bot, Cpu, MessageCircle, Package, Radio, Sparkles, Volume2, Wrench } from 'lucide-react'
import type { ComponentType } from 'react'

/** Tab key accepted by the Plugins Hub navigation strip. */
export type PluginsHubTab = ControlPlanePluginCategory | 'all' | 'market'

/** Visual descriptor for one plugin category tab/badge. */
export interface PluginCategoryMeta {
  readonly id: ControlPlanePluginCategory
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  readonly icon: ComponentType<{ className?: string }>
}

const OTHER_CATEGORY_META: PluginCategoryMeta = {
  id: 'other',
  label: '其他扩展',
  shortLabel: '其他',
  description: '社区通用与自定义功能插件',
  icon: Package,
}

/** Canonical ordered list of the 8 plugin categories matching `@elysia-ai/kernel`. */
export const PLUGIN_CATEGORIES: readonly PluginCategoryMeta[] = [
  {
    id: 'system',
    label: '系统底座',
    shortLabel: '系统底座',
    description: 'WebUI 控制台、数据库、Bot 运行时、Agent 核心与融合桥接',
    icon: Cpu,
  },
  {
    id: 'llm',
    label: '大模型',
    shortLabel: '大模型',
    description:
      '统一协议大模型接入（Chat Completions / OpenAI Responses / Anthropic Messages / Google Gemini / 自定义协议）',
    icon: Sparkles,
  },
  {
    id: 'agent',
    label: 'Agent 与记忆',
    shortLabel: 'Agent',
    description: '长期记忆、知识库与 Agent 能力增强',
    icon: Bot,
  },
  {
    id: 'tools',
    label: '工具集',
    shortLabel: '工具集',
    description: '文件/搜索/MCP 外部服务等 Agent 可调用工具',
    icon: Wrench,
  },
  {
    id: 'adapter',
    label: '聊天平台',
    shortLabel: '聊天平台',
    description: 'OneBot / QQ、Telegram、Discord、飞书、Satori、B 站直播等适配器',
    icon: MessageCircle,
  },
  {
    id: 'media',
    label: '语音与形象',
    shortLabel: '语音形象',
    description: 'TTS 语音合成、Live2D 驱动与音频播控',
    icon: Volume2,
  },
  {
    id: 'streaming',
    label: '直播导播',
    shortLabel: '直播导播',
    description: '点歌台、直播间状态机与导播台扩展',
    icon: Radio,
  },
  OTHER_CATEGORY_META,
]

const CATEGORY_MAP = new Map<ControlPlanePluginCategory, PluginCategoryMeta>(
  PLUGIN_CATEGORIES.map((item) => [item.id, item]),
)

/**
 * Look up display metadata (Chinese label, description, icon) for a canonical category key.
 *
 * @param category - Canonical plugin category key.
 * @returns Matching {@link PluginCategoryMeta} descriptor.
 */
export function getPluginCategoryMeta(category: ControlPlanePluginCategory): PluginCategoryMeta {
  return CATEGORY_MAP.get(category) ?? OTHER_CATEGORY_META
}
