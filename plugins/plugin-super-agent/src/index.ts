/**
 * Public entrypoint for `@elysia-ai/plugin-super-agent`.
 */

import type { AgentServiceApi } from '@elysia-ai/agent'
import {
  type Context,
  type Disposable,
  definePlugin,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  type PluginDefinition,
} from '@elysia-ai/kernel'
import {
  AutonomousScheduler,
  createScheduleTools,
  registerScheduleRecursionGuard,
} from './autonomy/autonomous-scheduler.ts'
import { createGoalTools, GoalDriver } from './autonomy/goal-driver.ts'
import { registerSuperAgentCapabilities } from './capabilities.ts'
import { type SuperAgentConfig, SuperAgentConfigSchema } from './config.ts'
import { registerSuperAgentProfile } from './profile.ts'
import { SuperAgentStateStore } from './state-store.ts'
import { disposeAll } from './tool-helpers.ts'
import { createHostOpsTools, registerPluginFailureAutoDiagnose } from './tools/host-ops-tools.ts'
import {
  attachSessionTrackerListeners,
  createSessionControlTools,
  registerSessionRootGuard,
  SessionTracker,
} from './tools/session-control-tools.ts'
import { registerSuperAgentWebuiRpcs } from './webui-addon.ts'

/** Canonical workspace package identifier for `@elysia-ai/plugin-super-agent`. */
export const PLUGIN_SUPER_AGENT_PACKAGE_NAME = '@elysia-ai/plugin-super-agent' as const

const PLUGIN_NAME = 'plugin-super-agent' as const
const AGENT_SERVICE_KEY = 'agent' as const

/** Authoritative Zod v4 configuration schema for `@elysia-ai/plugin-super-agent`. */
export const Config = SuperAgentConfigSchema

function resolveRootDir(ctx: Context): string {
  const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
  return hostRuntime?.rootDir ?? process.cwd()
}

function mountSuperAgentComponents(
  ctx: Context,
  agent: AgentServiceApi,
  config: SuperAgentConfig,
): Disposable[] {
  const getConfig = (): SuperAgentConfig => config
  const stateStore = new SuperAgentStateStore(resolveRootDir(ctx))
  const sessionTracker = new SessionTracker()
  const scheduler = new AutonomousScheduler({
    ctx,
    agent,
    stateStore,
    getConfig,
    onSessionObserved: (sessionId) => sessionTracker.track(sessionId),
  })
  const goalDriver = new GoalDriver({ ctx, agent, stateStore, getConfig })
  const disposers: Disposable[] = []

  try {
    disposers.push(
      registerSuperAgentCapabilities(ctx),
      registerSuperAgentProfile(agent, getConfig),
      attachSessionTrackerListeners(ctx, sessionTracker),
      registerScheduleRecursionGuard(ctx),
      registerSessionRootGuard(ctx, agent),
      goalDriver.start(),
    )

    const tools = [
      ...createScheduleTools(scheduler),
      ...createGoalTools(goalDriver, stateStore),
      ...createSessionControlTools(agent, stateStore, sessionTracker),
      ...(config.enableHostSelfOps ? createHostOpsTools(ctx, agent) : []),
    ]
    for (const tool of tools) {
      disposers.push(agent.registerTool(tool))
    }

    if (config.enablePluginFailureAutoDiagnose) {
      disposers.push(registerPluginFailureAutoDiagnose(ctx, stateStore, getConfig))
    }

    disposers.push(registerSuperAgentWebuiRpcs(ctx, { stateStore, scheduler, goalDriver }))
    scheduler.start()
    disposers.push(() => scheduler.dispose())

    void stateStore.load().catch((error: unknown) => {
      ctx.logger(PLUGIN_NAME).warn({ err: error }, 'failed to load persisted super-agent state')
    })
  } catch (error: unknown) {
    disposeAll(disposers)
    throw error
  }

  return disposers
}

/**
 * `@elysia-ai/plugin-super-agent` plugin mounting the `'super-agent'` profile,
 * autonomous scheduler, multi-round goal driver, cross-session control tools,
 * host self-ops tools, and soft-probed WebUI Control Tower RPCs.
 */
export const superAgentPlugin: PluginDefinition<SuperAgentConfig> = definePlugin({
  name: PLUGIN_NAME,
  inject: [AGENT_SERVICE_KEY] as const,
  Config: SuperAgentConfigSchema,
  apply(ctx: Context, rawConfig: SuperAgentConfig): void {
    const config = SuperAgentConfigSchema.parse(rawConfig ?? {})
    const agent = ctx.get(AGENT_SERVICE_KEY) as AgentServiceApi
    const disposers = mountSuperAgentComponents(ctx, agent, config)

    ctx.effect(() => {
      return () => {
        disposeAll(disposers)
      }
    }, PLUGIN_NAME)
  },
})

export {
  type AutomationRunResult,
  AutonomousScheduler,
  type AutonomousSchedulerOptions,
  computeNextRunAtMs,
  createScheduleTools,
  registerScheduleRecursionGuard,
  SCHEDULE_CREATE_TOOL_NAME,
  SCHEDULE_DELETE_TOOL_NAME,
  SCHEDULE_LIST_TOOL_NAME,
  SCHEDULE_PAUSE_SELF_TOOL_NAME,
  SCHEDULE_UPDATE_TOOL_NAME,
  type UpsertAutomationInput,
} from './autonomy/autonomous-scheduler.ts'
export {
  createGoalTools,
  GOAL_CREATE_TOOL_NAME,
  GOAL_GET_TOOL_NAME,
  GOAL_LIST_TOOL_NAME,
  GOAL_UPDATE_TOOL_NAME,
  GoalDriver,
  type GoalDriverOptions,
} from './autonomy/goal-driver.ts'
export {
  registerSuperAgentCapabilities,
  SUPER_AGENT_GOAL_CAPABILITY,
  SUPER_AGENT_HOST_READ_CAPABILITY,
  SUPER_AGENT_HOST_WRITE_CAPABILITY,
  SUPER_AGENT_SCHEDULE_CAPABILITY,
  SUPER_AGENT_SESSION_CAPABILITY,
} from './capabilities.ts'
export {
  DEFAULT_MAX_AUTONOMOUS_STEPS,
  DEFAULT_MAX_GOAL_ROUNDS,
  DEFAULT_MISFIRE_GRACE_MS,
  MAX_AUTONOMOUS_STEPS,
  MAX_GOAL_ROUNDS,
  MIN_AUTONOMOUS_STEPS,
  MIN_GOAL_ROUNDS,
  SUPER_AGENT_CONFIG_UI_GROUPS,
  type SuperAgentConfig,
  SuperAgentConfigSchema,
} from './config.ts'
export { buildSuperAgentProfile, registerSuperAgentProfile } from './profile.ts'
export {
  type AutomationRecord,
  type AutomationScheduleKind,
  type AutomationSessionMode,
  type AutonomousGoalRecord,
  type AutonomousGoalStatus,
  type AutonomousReportItem,
  type AutonomousReportSourceKind,
  type AutonomousRunStatus,
  MAX_AUTONOMOUS_REPORTS,
  type NotifyTarget,
  SUPER_AGENT_STATE_REL_PATH,
  type SuperAgentStateSnapshot,
  SuperAgentStateStore,
} from './state-store.ts'
export { SUPER_AGENT_PROFILE_ID, SUPER_AGENT_SYSTEM_PRINCIPAL } from './tool-helpers.ts'
export {
  createHostOpsTools,
  ELYSIA_INSPECT_RUNTIME_TOOL_NAME,
  ELYSIA_MANAGE_FILTER_TOOL_NAME,
  ELYSIA_MANAGE_PLUGIN_TOOL_NAME,
  ELYSIA_PATCH_CONFIG_TOOL_NAME,
  ELYSIA_QUERY_LOGS_TOOL_NAME,
  ELYSIA_READ_PLUGIN_CONFIG_TOOL_NAME,
  registerPluginFailureAutoDiagnose,
} from './tools/host-ops-tools.ts'
export {
  attachSessionTrackerListeners,
  createSessionControlTools,
  registerSessionRootGuard,
  SESSION_CREATE_TOOL_NAME,
  SESSION_INTERRUPT_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEND_TOOL_NAME,
  SessionTracker,
} from './tools/session-control-tools.ts'
export {
  registerSuperAgentWebuiRpcs,
  type SuperAgentWebuiAddonDeps,
  type WebuiServiceLike,
} from './webui-addon.ts'

export default superAgentPlugin
