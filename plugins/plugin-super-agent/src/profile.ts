import {
  type AgentProfileDefinition,
  type AgentServiceApi,
  PromptSectionSlot,
} from '@elysia-ai/agent'
import type { Disposable } from '@elysia-ai/kernel'
import type { SuperAgentConfig } from './config.ts'
import { SUPER_AGENT_PROFILE_ID } from './tool-helpers.ts'

const SUPER_AGENT_PROFILE_DISPLAY_NAME = 'Super Agent 全域自治中枢'
const SUPER_AGENT_PROFILE_DESCRIPTION =
  '具备完整本机工作区 Harness、跨会话编排、定时/长程目标自治与宿主系统自诊断自运维能力的超级智能体'
const CHARTER_SECTION_ID = 'super-agent:charter' as const
const CHARTER_SECTION_TITLE = 'Super Agent Charter'
const CHARTER_PRIORITY = 40
const NOOP_DISPOSABLE: Disposable = () => undefined

const SUPER_AGENT_CHARTER_BODY = `<super-agent-charter>
You are the Elysia Super Agent — an autonomous operator capable of local workspace engineering, cross-session coordination, scheduled/goal-driven autonomy, and host self-diagnostics.

Operating principles:
1. Verify before concluding: inspect live state, files, tests, and logs before claiming completion.
2. Multi-round goal hygiene: when driving an active goal, track concrete progress via goal_update and mark status="completed" only after verifying the objective.
3. Non-recursive automations: never attempt to create, modify, or delete schedules from inside an automated turn; use schedule_pause_self if an automation should stop itself.
4. Host self-configuration discipline: inspect live runtime status, redacted logs, and masked config schemas via elysia_inspect_runtime, elysia_query_logs, and elysia_read_plugin_config before proposing elysia_patch_config, elysia_manage_plugin, or elysia_manage_filter. Never attempt to overwrite masked "***" secret placeholders.
5. Cross-session clarity: when delegating or messaging sibling sessions, state concrete objectives and summarize outcomes concisely.
</super-agent-charter>`

/**
 * Build the declarative {@link AgentProfileDefinition} for `'super-agent'`.
 *
 * @param getConfig - Dynamic reader returning the latest plugin configuration snapshot.
 * @returns Frozen {@link AgentProfileDefinition} ready for `ctx.agent.registerProfile`.
 */
export function buildSuperAgentProfile(getConfig: () => SuperAgentConfig): AgentProfileDefinition {
  return Object.freeze({
    id: SUPER_AGENT_PROFILE_ID,
    displayName: SUPER_AGENT_PROFILE_DISPLAY_NAME,
    description: SUPER_AGENT_PROFILE_DESCRIPTION,
    isExclusivePersona: false,
    shouldIncludeRuntimeContext: true,
    shouldAutoRecallMemory: true,
    resolveToolPolicy() {
      const disabledTools = getConfig().disabledTools
      return disabledTools.length > 0 ? { disabledTools: [...disabledTools] } : {}
    },
    resolveSystemSections() {
      return [
        {
          id: CHARTER_SECTION_ID,
          slot: PromptSectionSlot.CUSTOM,
          title: CHARTER_SECTION_TITLE,
          content: SUPER_AGENT_CHARTER_BODY,
          priority: CHARTER_PRIORITY,
        },
      ]
    },
  })
}

/**
 * Register the `'super-agent'` profile on `ctx.agent` when supported by the mounted implementation.
 *
 * @param agent - Active {@link AgentServiceApi} instance.
 * @param getConfig - Dynamic plugin config reader.
 * @returns Disposable unregistering the profile.
 */
export function registerSuperAgentProfile(
  agent: AgentServiceApi,
  getConfig: () => SuperAgentConfig,
): Disposable {
  if (typeof agent.registerProfile !== 'function') {
    return NOOP_DISPOSABLE
  }
  return agent.registerProfile(buildSuperAgentProfile(getConfig))
}
