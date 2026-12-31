/**
 * Soft-probed WebUI Control Tower RPC registrations for `@elysia-ai/plugin-super-agent`.
 *
 * Uses a minimal structural interface so this plugin has zero dependency on
 * `@elysia-ai/webui` or `@elysia-ai/webui-client`.
 */

import type { Context, Disposable } from '@elysia-ai/kernel'
import { z } from 'zod'
import type { AutonomousScheduler } from './autonomy/autonomous-scheduler.ts'
import type { GoalDriver } from './autonomy/goal-driver.ts'
import { MAX_AUTONOMOUS_STEPS, MIN_AUTONOMOUS_STEPS } from './config.ts'
import type { SuperAgentStateStore } from './state-store.ts'
import {
  AUTOMATION_SCHEDULE_KINDS,
  AUTOMATION_SESSION_MODES,
  AUTONOMOUS_GOAL_STATUSES,
  bindOptionalService,
  disposeAll,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_AUTOMATION_PROMPT_LENGTH,
  MAX_AUTOMATION_RUNS,
  MIN_AUTOMATION_INTERVAL_MS,
  MIN_AUTOMATION_RUNS,
  NotifyTargetSchema,
} from './tool-helpers.ts'

const WEBUI_SERVICE_KEY = 'webui' as const
const RPC_NAMESPACE = 'superAgent' as const
const RPC_ACCESS_OBSERVER = 'observer' as const
const RPC_ACCESS_OWNER = 'owner' as const

const RPC_METHOD_GET_OVERVIEW = 'getOverview' as const
const RPC_METHOD_UPSERT_AUTOMATION = 'upsertAutomation' as const
const RPC_METHOD_TOGGLE_AUTOMATION = 'toggleAutomation' as const
const RPC_METHOD_RUN_AUTOMATION_NOW = 'runAutomationNow' as const
const RPC_METHOD_DELETE_AUTOMATION = 'deleteAutomation' as const
const RPC_METHOD_UPDATE_GOAL_STATUS = 'updateGoalStatus' as const
const RPC_METHOD_MARK_REPORT_READ = 'markReportRead' as const

/** Structural subset of `ctx.webui` required for RPC registration. */
export interface WebuiServiceLike {
  registerRpc<TInput, TOutput>(spec: {
    readonly namespace: string
    readonly method: string
    readonly summary: string
    readonly access?: 'owner' | 'observer' | 'public'
    readonly input: z.ZodType<TInput>
    readonly output: z.ZodType<TOutput>
    readonly handler: (input: TInput) => Promise<TOutput> | TOutput
  }): Disposable
}

const EmptyInputSchema = z.object({}).strict()
const IdInputSchema = z.object({ id: z.string().trim().min(1) }).strict()
const ToggleAutomationInputSchema = z
  .object({ id: z.string().trim().min(1), enabled: z.boolean() })
  .strict()
const UpdateGoalStatusInputSchema = z
  .object({
    id: z.string().trim().min(1),
    status: z.enum(AUTONOMOUS_GOAL_STATUSES),
  })
  .strict()
const MarkReportReadInputSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    markAll: z.boolean().optional(),
  })
  .strict()
const UpsertAutomationInputSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    name: z.string().trim().min(1).max(MAX_AUTOMATION_NAME_LENGTH),
    prompt: z.string().trim().min(1).max(MAX_AUTOMATION_PROMPT_LENGTH),
    scheduleKind: z.enum(AUTOMATION_SCHEDULE_KINDS),
    intervalMs: z.number().int().min(MIN_AUTOMATION_INTERVAL_MS).optional(),
    runAtMs: z.number().int().positive().optional(),
    cronExpr: z.string().trim().min(1).optional(),
    enabled: z.boolean().optional(),
    sessionMode: z.enum(AUTOMATION_SESSION_MODES).optional(),
    modelId: z.string().trim().min(1).optional(),
    maxSteps: z.number().int().min(MIN_AUTONOMOUS_STEPS).max(MAX_AUTONOMOUS_STEPS).optional(),
    maxRuns: z.number().int().min(MIN_AUTOMATION_RUNS).max(MAX_AUTOMATION_RUNS).optional(),
    notifyTarget: NotifyTargetSchema.optional(),
  })
  .strict()

const AnyOutputSchema = z.unknown()

/** Dependencies required by {@link registerSuperAgentWebuiRpcs}. */
export interface SuperAgentWebuiAddonDeps {
  readonly stateStore: SuperAgentStateStore
  readonly scheduler: AutonomousScheduler
  readonly goalDriver: GoalDriver
}

interface HostRegistrationState {
  refCount: number
  disposers: Disposable[]
}

const activeHostStates = new WeakMap<object, HostRegistrationState>()

function createHostReleaseDisposer(host: object, state: HostRegistrationState): Disposable {
  let isReleased = false
  return () => {
    if (isReleased) return
    isReleased = true
    state.refCount -= 1
    if (state.refCount > 0) return
    activeHostStates.delete(host)
    disposeAll(state.disposers)
  }
}

function bindHostRpcs(host: WebuiServiceLike & object, deps: SuperAgentWebuiAddonDeps): Disposable {
  const existing = activeHostStates.get(host)
  if (existing !== undefined) {
    existing.refCount += 1
    return createHostReleaseDisposer(host, existing)
  }

  const state: HostRegistrationState = { refCount: 1, disposers: [] }
  activeHostStates.set(host, state)

  const registerScopedRpc = <TInput, TOutput>(spec: {
    readonly method: string
    readonly summary: string
    readonly access: 'owner' | 'observer'
    readonly input: z.ZodType<TInput>
    readonly handler: (input: TInput) => Promise<TOutput> | TOutput
  }): void => {
    state.disposers.push(
      host.registerRpc({
        namespace: RPC_NAMESPACE,
        output: AnyOutputSchema,
        ...spec,
      }),
    )
  }

  registerScopedRpc({
    method: RPC_METHOD_GET_OVERVIEW,
    summary: '获取 Super Agent 定时任务、长程目标与自治简报总览',
    access: RPC_ACCESS_OBSERVER,
    input: EmptyInputSchema,
    handler: () => deps.stateStore.getSnapshot(),
  })
  registerScopedRpc({
    method: RPC_METHOD_UPSERT_AUTOMATION,
    summary: '创建或更新 Super Agent 定时自治任务',
    access: RPC_ACCESS_OWNER,
    input: UpsertAutomationInputSchema,
    handler: (input) => deps.scheduler.upsertAutomation(input),
  })
  registerScopedRpc({
    method: RPC_METHOD_TOGGLE_AUTOMATION,
    summary: '启用或暂停指定定时自治任务',
    access: RPC_ACCESS_OWNER,
    input: ToggleAutomationInputSchema,
    handler: (input) => deps.scheduler.toggleAutomation(input.id, input.enabled),
  })
  registerScopedRpc({
    method: RPC_METHOD_RUN_AUTOMATION_NOW,
    summary: '立即执行指定定时自治任务',
    access: RPC_ACCESS_OWNER,
    input: IdInputSchema,
    handler: (input) => deps.scheduler.runAutomationNow(input.id),
  })
  registerScopedRpc({
    method: RPC_METHOD_DELETE_AUTOMATION,
    summary: '删除指定定时自治任务',
    access: RPC_ACCESS_OWNER,
    input: IdInputSchema,
    handler: async (input) => ({
      id: input.id,
      deleted: await deps.scheduler.deleteAutomation(input.id),
    }),
  })
  registerScopedRpc({
    method: RPC_METHOD_UPDATE_GOAL_STATUS,
    summary: '更新指定长程自治目标状态',
    access: RPC_ACCESS_OWNER,
    input: UpdateGoalStatusInputSchema,
    handler: (input) => deps.goalDriver.updateGoal({ goalId: input.id, status: input.status }),
  })
  registerScopedRpc({
    method: RPC_METHOD_MARK_REPORT_READ,
    summary: '将单条或全部自治简报标记为已读',
    access: RPC_ACCESS_OWNER,
    input: MarkReportReadInputSchema,
    handler: async (input) => ({
      updated: await deps.stateStore.markReportRead(input),
    }),
  })

  return createHostReleaseDisposer(host, state)
}

/**
 * Soft-probe `ctx.get('webui', true)` and react to `internal/service` hot binds
 * so all 7 `superAgent/*` RPCs register automatically regardless of boot order.
 */
export function registerSuperAgentWebuiRpcs(
  ctx: Context,
  deps: SuperAgentWebuiAddonDeps,
): Disposable {
  return bindOptionalService<WebuiServiceLike & object>(ctx, WEBUI_SERVICE_KEY, (probed) => {
    if (typeof probed.registerRpc !== 'function') return undefined
    return bindHostRpcs(probed, deps)
  })
}
