import type { UiGroupSpec } from '@elysia-ai/kernel'
import { z } from 'zod'

/** Default step ceiling per autonomous turn. */
export const DEFAULT_MAX_AUTONOMOUS_STEPS = 16
/** Minimum step ceiling allowed per autonomous turn. */
export const MIN_AUTONOMOUS_STEPS = 1
/** Maximum step ceiling allowed per autonomous turn. */
export const MAX_AUTONOMOUS_STEPS = 64

/** Default round ceiling per multi-round autonomous goal. */
export const DEFAULT_MAX_GOAL_ROUNDS = 6
/** Minimum round ceiling allowed per multi-round autonomous goal. */
export const MIN_GOAL_ROUNDS = 1
/** Maximum round ceiling allowed per multi-round autonomous goal. */
export const MAX_GOAL_ROUNDS = 32

/** Default misfire grace window in milliseconds (5 minutes). */
export const DEFAULT_MISFIRE_GRACE_MS = 300_000
const MIN_MISFIRE_GRACE_MS = 10_000
const MAX_MISFIRE_GRACE_MS = 3_600_000

const GROUP_AUTONOMY = 'autonomy' as const
const GROUP_HOST_OPS = 'hostOps' as const
const GROUP_TOOLS = 'tools' as const
const RELOAD_TIER_L1 = 'L1' as const
const ICON_CLOCK = 'clock' as const
const ICON_SLIDERS = 'sliders' as const
const ICON_SHIELD = 'shield' as const

/** Declarative WebUI grouping metadata for the Super Agent configuration form. */
export const SUPER_AGENT_CONFIG_UI_GROUPS: readonly UiGroupSpec[] = Object.freeze([
  {
    id: GROUP_AUTONOMY,
    title: '自治调度与目标推进',
    description: '配置定时任务步数上限、错失窗口保护以及长程多轮目标自动续跑策略。',
    icon: ICON_CLOCK,
    order: 1,
  },
  {
    id: GROUP_HOST_OPS,
    title: '宿主自诊断与自配置',
    description: '控制是否向 Super Agent 开放宿主运行时检查、日志检索与审批受控配置变更工具。',
    icon: ICON_SLIDERS,
    order: 2,
  },
  {
    id: GROUP_TOOLS,
    title: '工具裁剪',
    description: '按工具名禁用不需要暴露给 Super Agent 的能力。',
    icon: ICON_SHIELD,
    order: 3,
  },
])

/**
 * Authoritative Zod v4 configuration schema for `@elysia-ai/plugin-super-agent`.
 */
export const SuperAgentConfigSchema = z
  .object({
    defaultMaxAutonomousSteps: z
      .number()
      .int()
      .min(MIN_AUTONOMOUS_STEPS)
      .max(MAX_AUTONOMOUS_STEPS)
      .default(DEFAULT_MAX_AUTONOMOUS_STEPS)
      .meta({
        title: '自治回合最大步数',
        description: '定时任务或后台自治回合默认的模型最大推理步数（1 至 64）。',
        group: GROUP_AUTONOMY,
        order: 1,
        reloadTier: RELOAD_TIER_L1,
      }),
    defaultMaxGoalRounds: z
      .number()
      .int()
      .min(MIN_GOAL_ROUNDS)
      .max(MAX_GOAL_ROUNDS)
      .default(DEFAULT_MAX_GOAL_ROUNDS)
      .meta({
        title: '长程目标最大轮数',
        description: '多轮自治目标默认的自动续跑轮数上限（1 至 32）。',
        group: GROUP_AUTONOMY,
        order: 2,
        reloadTier: RELOAD_TIER_L1,
      }),
    misfireGraceMs: z
      .number()
      .int()
      .min(MIN_MISFIRE_GRACE_MS)
      .max(MAX_MISFIRE_GRACE_MS)
      .default(DEFAULT_MISFIRE_GRACE_MS)
      .meta({
        title: '错失触发宽限窗口（毫秒）',
        description: '宿主休眠恢复后超过该窗口的任务将跳过补跑并推进至下次未来时刻。',
        group: GROUP_AUTONOMY,
        order: 3,
        reloadTier: RELOAD_TIER_L1,
      }),
    enableGoalDriver: z.boolean().default(true).meta({
      title: '启用长程目标推进器',
      description: '在回合正常完成后自动续跑会话中尚未收敛的活跃目标。',
      group: GROUP_AUTONOMY,
      order: 4,
      reloadTier: RELOAD_TIER_L1,
    }),
    enableHostSelfOps: z.boolean().default(true).meta({
      title: '启用宿主自诊断与自配置',
      description: '注册 elysia_inspect_runtime / elysia_query_logs / elysia_patch_config 等工具。',
      group: GROUP_HOST_OPS,
      order: 1,
      reloadTier: RELOAD_TIER_L1,
    }),
    enablePluginFailureAutoDiagnose: z.boolean().default(false).meta({
      title: '插件故障自动诊断',
      description: '监听 plugin/status-changed 并在插件进入 failed 状态时写入诊断简报。',
      group: GROUP_HOST_OPS,
      order: 2,
      reloadTier: RELOAD_TIER_L1,
    }),
    disabledTools: z.array(z.string()).default([]).meta({
      title: '禁用工具列表',
      description: '在 super-agent Profile 中显式排除的工具名称集合。',
      group: GROUP_TOOLS,
      order: 1,
      reloadTier: RELOAD_TIER_L1,
    }),
  })
  .strict()
  .meta({
    title: 'Super Agent 全域自治中枢',
    description: '管理跨时间自治调度、多轮目标驱动、跨会话编排与宿主自运维策略。',
    uiGroups: [...SUPER_AGENT_CONFIG_UI_GROUPS],
  })

/** Parsed plugin configuration inferred from {@link SuperAgentConfigSchema}. */
export type SuperAgentConfig = z.infer<typeof SuperAgentConfigSchema>
