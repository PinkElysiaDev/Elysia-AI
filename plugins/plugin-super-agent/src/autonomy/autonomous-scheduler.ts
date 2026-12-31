import {
  AgentEventName,
  type AgentServiceApi,
  ContentBlockType,
  ToolApprovalMode,
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionContext,
  ToolGuardAction,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { type Context, type Disposable, generateUuidV7 } from '@elysia-ai/kernel'
import { type ChannelTarget, h } from '@elysia-ai/protocol'
import { computeNextCronRunAt, parseCronExpression, type RuntimeService } from '@elysia-ai/runtime'
import { z } from 'zod'
import { SUPER_AGENT_SCHEDULE_CAPABILITY } from '../capabilities.ts'
import { MAX_AUTONOMOUS_STEPS, MIN_AUTONOMOUS_STEPS, type SuperAgentConfig } from '../config.ts'
import type {
  AutomationRecord,
  AutomationScheduleKind,
  AutomationSessionMode,
  AutonomousRunStatus,
  NotifyTarget,
  SuperAgentStateStore,
} from '../state-store.ts'
import {
  AUTOMATION_ID_METADATA_KEY,
  AUTOMATION_SCHEDULE_KINDS,
  AUTOMATION_SESSION_MODES,
  AUTOMATION_TURN_FLAG_KEY,
  createErrorResult,
  createJsonResult,
  eraseToolEntry,
  extractTurnReplyText,
  formatErrorAsToolResult,
  isAutomationTurnMetadata,
  MAX_AUTOMATION_INTERVAL_MS,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_AUTOMATION_PROMPT_LENGTH,
  MAX_AUTOMATION_RUNS,
  MIN_AUTOMATION_INTERVAL_MS,
  MIN_AUTOMATION_RUNS,
  NotifyTargetSchema,
  RUN_STATUS_ERROR,
  RUN_STATUS_OK,
  SUPER_AGENT_PROFILE_ID,
  SUPER_AGENT_SYSTEM_PRINCIPAL,
  TURN_PHASE_COMPLETED,
  truncateSummary,
} from '../tool-helpers.ts'

/** Tool name creating a new autonomous schedule. */
export const SCHEDULE_CREATE_TOOL_NAME = 'schedule_create' as const
/** Tool name listing persisted autonomous schedules. */
export const SCHEDULE_LIST_TOOL_NAME = 'schedule_list' as const
/** Tool name updating an existing autonomous schedule. */
export const SCHEDULE_UPDATE_TOOL_NAME = 'schedule_update' as const
/** Tool name deleting an autonomous schedule. */
export const SCHEDULE_DELETE_TOOL_NAME = 'schedule_delete' as const
/** Tool name allowing an active automation turn to pause only itself. */
export const SCHEDULE_PAUSE_SELF_TOOL_NAME = 'schedule_pause_self' as const

const RECURSIVE_BLOCKED_SCHEDULE_TOOLS: ReadonlySet<string> = new Set([
  SCHEDULE_CREATE_TOOL_NAME,
  SCHEDULE_UPDATE_TOOL_NAME,
  SCHEDULE_DELETE_TOOL_NAME,
])

const SCHEDULER_TICK_INTERVAL_MS = 15_000
const FALLBACK_RETRY_INTERVAL_MS = 60_000
const MAX_PAUSE_REASON_LENGTH = 500
const REPLY_EVENT_FETCH_LIMIT = 50
const SCHEDULER_TIMEZONE = 'UTC' as const
const AUTOMATION_PLATFORM = 'super-agent' as const
const AUTOMATION_BOT_ID = 'super-agent-scheduler' as const
const AUTOMATION_CONVERSATION_PREFIX = 'super-agent:automation:' as const
const DEDICATED_SESSION_SUFFIX = 'dedicated' as const
const REPORT_SOURCE_AUTOMATION = 'automation' as const
const RUNTIME_SERVICE_KEY = 'runtime' as const
const LOGGER_SCOPE = 'super-agent:scheduler' as const
const NOTIFY_STATUS_OK_LABEL = '完成'
const NOTIFY_STATUS_ERROR_LABEL = '异常'

const ScheduleCreateInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(MAX_AUTOMATION_NAME_LENGTH)
      .describe('Concise human-readable schedule name'),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(MAX_AUTOMATION_PROMPT_LENGTH)
      .describe('Instruction prompt submitted to the Super Agent on each firing'),
    scheduleKind: z
      .enum(AUTOMATION_SCHEDULE_KINDS)
      .describe('Schedule cadence: interval, once, or 5-field cron expression'),
    intervalMs: z
      .number()
      .int()
      .min(MIN_AUTOMATION_INTERVAL_MS)
      .max(MAX_AUTOMATION_INTERVAL_MS)
      .optional()
      .describe('Repeat interval in milliseconds (required when scheduleKind="interval")'),
    runAtMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target UTC epoch millisecond timestamp (required when scheduleKind="once")'),
    cronExpr: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Standard 5-field cron expression (required when scheduleKind="cron")'),
    sessionMode: z
      .enum(AUTOMATION_SESSION_MODES)
      .default('fresh')
      .describe('Reuse a dedicated session or spawn a fresh session for each run'),
    modelId: z.string().trim().min(1).optional().describe('Optional model override'),
    maxSteps: z.number().int().min(MIN_AUTONOMOUS_STEPS).max(MAX_AUTONOMOUS_STEPS).optional(),
    maxRuns: z.number().int().min(MIN_AUTOMATION_RUNS).max(MAX_AUTOMATION_RUNS).optional(),
    enabled: z.boolean().default(true),
    notifyTarget: NotifyTargetSchema.optional().describe(
      'Optional channel target to deliver completion summaries via ctx.runtime.send',
    ),
  })
  .strict()

const ScheduleListInputSchema = z
  .object({
    includeDisabled: z.boolean().default(true),
  })
  .strict()

const ScheduleUpdateInputSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(MAX_AUTOMATION_NAME_LENGTH).optional(),
    prompt: z.string().trim().min(1).max(MAX_AUTOMATION_PROMPT_LENGTH).optional(),
    enabled: z.boolean().optional(),
    intervalMs: z
      .number()
      .int()
      .min(MIN_AUTOMATION_INTERVAL_MS)
      .max(MAX_AUTOMATION_INTERVAL_MS)
      .optional(),
    runAtMs: z.number().int().positive().optional(),
    cronExpr: z.string().trim().min(1).optional(),
    maxSteps: z.number().int().min(MIN_AUTONOMOUS_STEPS).max(MAX_AUTONOMOUS_STEPS).optional(),
    maxRuns: z
      .number()
      .int()
      .min(MIN_AUTOMATION_RUNS)
      .max(MAX_AUTOMATION_RUNS)
      .nullable()
      .optional(),
    notifyTarget: NotifyTargetSchema.nullable().optional(),
  })
  .strict()

const ScheduleDeleteInputSchema = z
  .object({
    id: z.string().trim().min(1),
  })
  .strict()

const SchedulePauseSelfInputSchema = z
  .object({
    automationId: z.string().trim().min(1).describe('ID of the currently running automation'),
    reason: z.string().trim().max(MAX_PAUSE_REASON_LENGTH).optional(),
  })
  .strict()

/** Input accepted by {@link AutonomousScheduler.upsertAutomation}. */
export interface UpsertAutomationInput {
  readonly id?: string
  readonly name: string
  readonly prompt: string
  readonly scheduleKind: AutomationScheduleKind
  readonly intervalMs?: number
  readonly runAtMs?: number
  readonly cronExpr?: string
  readonly enabled?: boolean
  readonly sessionMode?: AutomationSessionMode
  readonly dedicatedSessionId?: string
  readonly modelId?: string
  readonly maxSteps?: number
  readonly maxRuns?: number
  readonly notifyTarget?: NotifyTarget
}

/** Result returned when an automation executes. */
export interface AutomationRunResult {
  readonly automationId: string
  readonly sessionId: string
  readonly turnId: string
  readonly status: AutonomousRunStatus
  readonly summary: string
}

/** Options controlling {@link AutonomousScheduler}. */
export interface AutonomousSchedulerOptions {
  readonly ctx: Context
  readonly agent: AgentServiceApi
  readonly stateStore: SuperAgentStateStore
  readonly getConfig: () => SuperAgentConfig
  readonly onSessionObserved?: (sessionId: string) => void
  readonly now?: () => number
  readonly tickIntervalMs?: number
}

interface ScheduleCadenceSpec {
  readonly scheduleKind: AutomationScheduleKind
  readonly intervalMs?: number
  readonly runAtMs?: number
  readonly cronExpr?: string
}

interface AutomationTurnOutcome {
  readonly sessionId: string
  readonly turnId: string
  readonly status: AutonomousRunStatus
  readonly summary: string
}

/**
 * Validate schedule cadence parameters and compute the initial or next UTC firing time.
 */
export function computeNextRunAtMs(spec: ScheduleCadenceSpec, afterMs: number): number | undefined {
  if (spec.scheduleKind === 'interval') {
    if (spec.intervalMs === undefined || spec.intervalMs < MIN_AUTOMATION_INTERVAL_MS) {
      throw new Error(`intervalMs must be at least ${String(MIN_AUTOMATION_INTERVAL_MS)} ms`)
    }
    return afterMs + spec.intervalMs
  }
  if (spec.scheduleKind === 'once') {
    if (spec.runAtMs === undefined || !Number.isFinite(spec.runAtMs)) {
      throw new Error('runAtMs is required for once schedules')
    }
    return spec.runAtMs > afterMs ? spec.runAtMs : undefined
  }
  if (spec.cronExpr === undefined || spec.cronExpr.trim().length === 0) {
    throw new Error('cronExpr is required for cron schedules')
  }
  const parsed = parseCronExpression(spec.cronExpr)
  return computeNextCronRunAt(parsed, afterMs, SCHEDULER_TIMEZONE)
}

function resolveNextRunAtMs(
  spec: ScheduleCadenceSpec,
  isEnabled: boolean,
  afterMs: number,
): number | undefined {
  return isEnabled ? computeNextRunAtMs(spec, afterMs) : undefined
}

function advanceCronPastNow(cronExpr: string, nowMs: number): number | undefined {
  try {
    return computeNextCronRunAt(parseCronExpression(cronExpr), nowMs, SCHEDULER_TIMEZONE)
  } catch {
    return undefined
  }
}

function advanceIntervalPastNow(scheduledAtMs: number, intervalMs: number, nowMs: number): number {
  const safeInterval = Math.max(MIN_AUTOMATION_INTERVAL_MS, intervalMs)
  const missedSlots = Math.floor((nowMs - scheduledAtMs) / safeInterval) + 1
  return scheduledAtMs + missedSlots * safeInterval
}

function computePostMisfireNextRunAtMs(
  record: AutomationRecord,
  nowMs: number,
): number | undefined {
  if (record.scheduleKind === 'once') {
    return undefined
  }
  if (record.scheduleKind === 'interval' && record.intervalMs !== undefined) {
    return advanceIntervalPastNow(record.nextRunAtMs ?? nowMs, record.intervalMs, nowMs)
  }
  if (record.scheduleKind === 'cron' && record.cronExpr !== undefined) {
    return advanceCronPastNow(record.cronExpr, nowMs)
  }
  return undefined
}

function computeNextRunAfterExecution(
  record: AutomationRecord,
  nextRunCount: number,
  completedAtMs: number,
): { readonly nextRunAtMs?: number; readonly enabled: boolean } {
  const hasReachedMaxRuns = record.maxRuns !== undefined && nextRunCount >= record.maxRuns
  if (hasReachedMaxRuns || record.scheduleKind === 'once') {
    return { nextRunAtMs: undefined, enabled: false }
  }
  if (record.scheduleKind === 'interval') {
    const intervalMs = Math.max(
      MIN_AUTOMATION_INTERVAL_MS,
      record.intervalMs ?? FALLBACK_RETRY_INTERVAL_MS,
    )
    return { nextRunAtMs: completedAtMs + intervalMs, enabled: record.enabled }
  }
  const nextCron =
    record.cronExpr !== undefined ? advanceCronPastNow(record.cronExpr, completedAtMs) : undefined
  return {
    nextRunAtMs: nextCron,
    enabled: nextCron !== undefined && record.enabled,
  }
}

function buildAutomationRecord(
  input: UpsertAutomationInput,
  existing: AutomationRecord | undefined,
  defaultMaxSteps: number,
  nowMs: number,
): AutomationRecord {
  const enabled = input.enabled ?? existing?.enabled ?? true
  const maxSteps = input.maxSteps ?? existing?.maxSteps ?? defaultMaxSteps
  const sessionMode = input.sessionMode ?? existing?.sessionMode ?? 'fresh'
  const dedicatedSessionId = input.dedicatedSessionId ?? existing?.dedicatedSessionId
  const nextRunAtMs = resolveNextRunAtMs(input, enabled, nowMs)

  return {
    id: existing?.id ?? input.id ?? generateUuidV7(),
    name: input.name,
    prompt: input.prompt,
    scheduleKind: input.scheduleKind,
    ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
    ...(input.runAtMs !== undefined ? { runAtMs: input.runAtMs } : {}),
    ...(input.cronExpr !== undefined ? { cronExpr: input.cronExpr } : {}),
    enabled,
    sessionMode,
    ...(dedicatedSessionId !== undefined ? { dedicatedSessionId } : {}),
    ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
    maxSteps,
    ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    runCount: existing?.runCount ?? 0,
    ...(nextRunAtMs !== undefined ? { nextRunAtMs } : {}),
    ...(existing?.lastRunAtMs !== undefined ? { lastRunAtMs: existing.lastRunAtMs } : {}),
    ...(existing?.lastSessionId !== undefined ? { lastSessionId: existing.lastSessionId } : {}),
    ...(existing?.lastStatus !== undefined ? { lastStatus: existing.lastStatus } : {}),
    ...(existing?.lastSummary !== undefined ? { lastSummary: existing.lastSummary } : {}),
    ...(input.notifyTarget !== undefined ? { notifyTarget: input.notifyTarget } : {}),
    createdAt: existing?.createdAt ?? nowMs,
    updatedAt: nowMs,
  }
}

function isSelfPauseAllowed(toolCtx: ToolExecutionContext): boolean {
  const activeId = toolCtx.metadata?.[AUTOMATION_ID_METADATA_KEY]
  const requestedId = (toolCtx.resolvedInput as { readonly automationId?: unknown } | undefined)
    ?.automationId
  return typeof activeId === 'string' && activeId.length > 0 && requestedId === activeId
}

/**
 * Interval, one-shot, and 5-field cron autonomous scheduler with misfire grace protection,
 * report persistence, and optional outbound channel notifications.
 */
export class AutonomousScheduler {
  private readonly ctx: Context
  private readonly agent: AgentServiceApi
  private readonly stateStore: SuperAgentStateStore
  private readonly getConfig: () => SuperAgentConfig
  private readonly onSessionObserved?: (sessionId: string) => void
  private readonly now: () => number
  private readonly tickIntervalMs: number
  private readonly runningIds = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private isDisposed = false

  constructor(options: AutonomousSchedulerOptions) {
    this.ctx = options.ctx
    this.agent = options.agent
    this.stateStore = options.stateStore
    this.getConfig = options.getConfig
    this.onSessionObserved = options.onSessionObserved
    this.now = options.now ?? Date.now
    this.tickIntervalMs = options.tickIntervalMs ?? SCHEDULER_TICK_INTERVAL_MS
  }

  /** Start the background interval ticker (idempotent). */
  start(): void {
    if (this.timer !== undefined || this.isDisposed) return
    this.timer = setInterval(() => {
      void this.tickNow().catch((error: unknown) => {
        this.ctx.logger(LOGGER_SCOPE).warn({ err: error }, 'autonomous scheduler tick failed')
      })
    }, this.tickIntervalMs)
    this.timer.unref?.()
  }

  /** Stop the background ticker and prevent further dispatches. */
  dispose(): void {
    this.isDisposed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** List all persisted automation records. */
  listAutomations(): readonly AutomationRecord[] {
    return this.stateStore.listAutomations()
  }

  /** Create or update an automation schedule and persist atomically. */
  async upsertAutomation(input: UpsertAutomationInput): Promise<AutomationRecord> {
    const existing = input.id !== undefined ? this.stateStore.getAutomation(input.id) : undefined
    const record = buildAutomationRecord(
      input,
      existing,
      this.getConfig().defaultMaxAutonomousSteps,
      this.now(),
    )
    return this.stateStore.upsertAutomation(record)
  }

  /** Toggle an automation's enabled flag and recompute `nextRunAtMs` when re-enabled. */
  async toggleAutomation(id: string, enabled: boolean): Promise<AutomationRecord> {
    const existing = this.requireAutomation(id)
    const nowMs = this.now()
    const nextRunAtMs = resolveNextRunAtMs(existing, enabled, nowMs)
    return this.stateStore.upsertAutomation({
      ...existing,
      enabled,
      nextRunAtMs,
      updatedAt: nowMs,
    })
  }

  /** Pause an automation without throwing if already paused. */
  async pauseAutomation(id: string, reason?: string): Promise<AutomationRecord> {
    const existing = this.requireAutomation(id)
    const trimmedReason = reason?.trim()
    const summarySuffix =
      trimmedReason !== undefined && trimmedReason.length > 0 ? `: ${trimmedReason}` : ''
    return this.stateStore.upsertAutomation({
      ...existing,
      enabled: false,
      nextRunAtMs: undefined,
      lastSummary: truncateSummary(`Paused self${summarySuffix}`),
      updatedAt: this.now(),
    })
  }

  /** Update mutable fields on an existing automation record. */
  async patchAutomation(
    id: string,
    patch: {
      readonly name?: string
      readonly prompt?: string
      readonly enabled?: boolean
      readonly intervalMs?: number
      readonly runAtMs?: number
      readonly cronExpr?: string
      readonly maxSteps?: number
      readonly maxRuns?: number | null
      readonly notifyTarget?: NotifyTarget | null
    },
  ): Promise<AutomationRecord> {
    const existing = this.requireAutomation(id)
    const nowMs = this.now()
    const enabled = patch.enabled ?? existing.enabled
    const intervalMs = patch.intervalMs ?? existing.intervalMs
    const runAtMs = patch.runAtMs ?? existing.runAtMs
    const cronExpr = patch.cronExpr ?? existing.cronExpr
    const shouldRecomputeNext =
      patch.enabled !== undefined ||
      patch.intervalMs !== undefined ||
      patch.runAtMs !== undefined ||
      patch.cronExpr !== undefined
    const nextRunAtMs = shouldRecomputeNext
      ? resolveNextRunAtMs(
          { scheduleKind: existing.scheduleKind, intervalMs, runAtMs, cronExpr },
          enabled,
          nowMs,
        )
      : enabled
        ? existing.nextRunAtMs
        : undefined
    const nextMaxRuns = patch.maxRuns === null ? undefined : (patch.maxRuns ?? existing.maxRuns)
    const nextNotifyTarget =
      patch.notifyTarget === null ? undefined : (patch.notifyTarget ?? existing.notifyTarget)

    return this.stateStore.upsertAutomation({
      ...existing,
      name: patch.name ?? existing.name,
      prompt: patch.prompt ?? existing.prompt,
      enabled,
      intervalMs,
      runAtMs,
      cronExpr,
      maxSteps: patch.maxSteps ?? existing.maxSteps,
      maxRuns: nextMaxRuns,
      notifyTarget: nextNotifyTarget,
      nextRunAtMs,
      updatedAt: nowMs,
    })
  }

  /** Delete an automation by exact `id`. */
  async deleteAutomation(id: string): Promise<boolean> {
    return this.stateStore.deleteAutomation(id)
  }

  /**
   * Evaluate all due automations deterministically (exposed for tests and background ticks).
   * Applies `misfireGraceMs` protection so stale slots after host sleep do not trigger storms.
   */
  async tickNow(): Promise<readonly AutomationRunResult[]> {
    if (this.isDisposed) return []
    const nowMs = this.now()
    const graceMs = this.getConfig().misfireGraceMs
    const results: AutomationRunResult[] = []

    for (const record of this.stateStore.listAutomations()) {
      if (!record.enabled || record.nextRunAtMs === undefined) continue
      if (this.runningIds.has(record.id) || nowMs < record.nextRunAtMs) continue

      if (nowMs > record.nextRunAtMs + graceMs) {
        await this.advanceMisfiredAutomation(record, nowMs)
        continue
      }

      results.push(await this.executeAutomation(record))
    }
    return results
  }

  /** Trigger immediate execution of an automation regardless of its scheduled slot. */
  async runAutomationNow(id: string): Promise<AutomationRunResult> {
    return this.executeAutomation(this.requireAutomation(id))
  }

  private requireAutomation(id: string): AutomationRecord {
    const existing = this.stateStore.getAutomation(id)
    if (existing === undefined) {
      throw new Error(`Automation not found: ${id}`)
    }
    return existing
  }

  private async advanceMisfiredAutomation(record: AutomationRecord, nowMs: number): Promise<void> {
    const nextRunAtMs = computePostMisfireNextRunAtMs(record, nowMs)
    await this.stateStore.upsertAutomation({
      ...record,
      nextRunAtMs,
      enabled: record.scheduleKind === 'once' ? false : nextRunAtMs !== undefined,
      updatedAt: nowMs,
    })
  }

  private async resolveExecutionSessionId(record: AutomationRecord): Promise<string> {
    if (record.sessionMode === 'dedicated' && record.dedicatedSessionId !== undefined) {
      const existing = await this.agent.getSession(record.dedicatedSessionId)
      if (existing !== null) return existing.id
    }
    const suffix = record.sessionMode === 'dedicated' ? DEDICATED_SESSION_SUFFIX : generateUuidV7()
    const created = await this.agent.createSession({
      conversationKey: `${AUTOMATION_CONVERSATION_PREFIX}${record.id}:${suffix}`,
      platform: AUTOMATION_PLATFORM,
      botId: AUTOMATION_BOT_ID,
      channelId: record.id,
      ownerUserId: SUPER_AGENT_SYSTEM_PRINCIPAL.userId,
      modelId: record.modelId,
    })
    this.onSessionObserved?.(created.id)
    return created.id
  }

  private async runAutomationTurn(record: AutomationRecord): Promise<AutomationTurnOutcome> {
    let sessionId = ''
    let turnId = ''
    try {
      sessionId = await this.resolveExecutionSessionId(record)
      const handle = await this.agent.submitTurn({
        sessionId,
        content: [{ type: ContentBlockType.TEXT, text: record.prompt }],
        principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
        profileId: SUPER_AGENT_PROFILE_ID,
        modelId: record.modelId,
        maxSteps: record.maxSteps,
        approvalMode: ToolApprovalMode.AUTO_APPROVE,
        metadata: {
          [AUTOMATION_TURN_FLAG_KEY]: true,
          [AUTOMATION_ID_METADATA_KEY]: record.id,
        },
      })
      turnId = handle.turnId
      const outcome = await handle.done
      const status: AutonomousRunStatus =
        outcome.finalPhase === TURN_PHASE_COMPLETED ? RUN_STATUS_OK : RUN_STATUS_ERROR
      const replyText = await this.resolveTurnReplyText(sessionId, turnId, outcome.finalText)
      const summary = truncateSummary(
        replyText.length > 0
          ? replyText
          : (outcome.errorMessage ?? `Automation ended with phase "${outcome.finalPhase}"`),
      )
      return { sessionId, turnId, status, summary }
    } catch (error: unknown) {
      const summary = truncateSummary(error instanceof Error ? error.message : String(error))
      return { sessionId, turnId, status: RUN_STATUS_ERROR, summary }
    }
  }

  private async resolveTurnReplyText(
    sessionId: string,
    turnId: string,
    finalText: string,
  ): Promise<string> {
    const trimmed = finalText.trim()
    if (trimmed.length > 0) return trimmed
    const eventsPage = await this.agent.listEvents(sessionId, {
      isTail: true,
      limit: REPLY_EVENT_FETCH_LIMIT,
    })
    return extractTurnReplyText(eventsPage.items, turnId)
  }

  private async executeAutomation(record: AutomationRecord): Promise<AutomationRunResult> {
    this.runningIds.add(record.id)
    const startedAtMs = this.now()
    let outcome: AutomationTurnOutcome
    try {
      outcome = await this.runAutomationTurn(record)
    } finally {
      this.runningIds.delete(record.id)
    }

    const completedAtMs = this.now()
    await this.recordAutomationOutcome(record, outcome, startedAtMs, completedAtMs)
    await this.notifyIfConfigured(record.notifyTarget, record.name, outcome.status, outcome.summary)

    return {
      automationId: record.id,
      sessionId: outcome.sessionId,
      turnId: outcome.turnId,
      status: outcome.status,
      summary: outcome.summary,
    }
  }

  private async recordAutomationOutcome(
    record: AutomationRecord,
    outcome: AutomationTurnOutcome,
    startedAtMs: number,
    completedAtMs: number,
  ): Promise<void> {
    const current = this.stateStore.getAutomation(record.id) ?? record
    const nextRunCount = current.runCount + 1
    const cadenceUpdate = computeNextRunAfterExecution(current, nextRunCount, completedAtMs)
    const shouldSaveDedicatedSession =
      current.sessionMode === 'dedicated' && outcome.sessionId.length > 0

    await this.stateStore.upsertAutomation({
      ...current,
      ...(shouldSaveDedicatedSession ? { dedicatedSessionId: outcome.sessionId } : {}),
      runCount: nextRunCount,
      enabled: cadenceUpdate.enabled,
      nextRunAtMs: cadenceUpdate.nextRunAtMs,
      lastRunAtMs: startedAtMs,
      ...(outcome.sessionId.length > 0 ? { lastSessionId: outcome.sessionId } : {}),
      lastStatus: outcome.status,
      lastSummary: outcome.summary,
      updatedAt: completedAtMs,
    })

    await this.stateStore.appendReport({
      sourceKind: REPORT_SOURCE_AUTOMATION,
      sourceId: record.id,
      title: record.name,
      sessionId: outcome.sessionId,
      turnId: outcome.turnId,
      summary: outcome.summary,
      status: outcome.status,
      createdAt: completedAtMs,
    })
  }

  private async notifyIfConfigured(
    notifyTarget: NotifyTarget | undefined,
    title: string,
    status: AutonomousRunStatus,
    summary: string,
  ): Promise<void> {
    if (notifyTarget === undefined) return
    const runtime = this.ctx.get(RUNTIME_SERVICE_KEY, true) as RuntimeService | undefined
    if (runtime === undefined || typeof runtime.send !== 'function') return
    const target: ChannelTarget = {
      platform: notifyTarget.platform,
      botId: notifyTarget.botId,
      channelId: notifyTarget.channelId,
      isDirect: notifyTarget.isDirect,
    }
    const label = status === RUN_STATUS_OK ? NOTIFY_STATUS_OK_LABEL : NOTIFY_STATUS_ERROR_LABEL
    try {
      await runtime.send(target, [h.text(`[Super Agent 定时任务${label}] ${title}\n${summary}`)])
    } catch (error: unknown) {
      this.ctx.logger(LOGGER_SCOPE).warn({ err: error }, 'failed to deliver automation summary')
    }
  }
}

/**
 * Register the `tools/pre-execute` anti-self-replication guard blocking recursive schedule
 * mutations during automation turns while permitting `schedule_pause_self` for self only.
 */
export function registerScheduleRecursionGuard(ctx: Context): Disposable {
  return ctx.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
    if (!isAutomationTurnMetadata(toolCtx.metadata)) {
      return next()
    }
    if (RECURSIVE_BLOCKED_SCHEDULE_TOOLS.has(toolCtx.toolName)) {
      return {
        action: ToolGuardAction.DENY,
        reason: `Tool "${toolCtx.toolName}" is blocked during automated turns to prevent self-replicating schedules.`,
        errorCode: ToolErrorCode.GUARD_DENIED,
      }
    }
    if (toolCtx.toolName === SCHEDULE_PAUSE_SELF_TOOL_NAME && !isSelfPauseAllowed(toolCtx)) {
      return {
        action: ToolGuardAction.DENY,
        reason: 'schedule_pause_self may only pause the currently executing automation ID.',
        errorCode: ToolErrorCode.GUARD_DENIED,
      }
    }
    return next()
  })
}

function createScheduleCreateTool(scheduler: AutonomousScheduler): ToolEntry {
  return eraseToolEntry<z.infer<typeof ScheduleCreateInputSchema>>({
    name: SCHEDULE_CREATE_TOOL_NAME,
    description:
      'Create a persistent autonomous schedule (interval, once, or 5-field cron) that runs Super Agent turns.',
    inputSchema: ScheduleCreateInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [SUPER_AGENT_SCHEDULE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Use schedule_create for recurring checks or delayed follow-ups. Prefer cron or interval>=60000ms and never call it inside an automated turn.',
    async execute(input) {
      try {
        const record = await scheduler.upsertAutomation({
          name: input.name,
          prompt: input.prompt,
          scheduleKind: input.scheduleKind,
          intervalMs: input.intervalMs,
          runAtMs: input.runAtMs,
          cronExpr: input.cronExpr,
          enabled: input.enabled,
          sessionMode: input.sessionMode,
          modelId: input.modelId,
          maxSteps: input.maxSteps,
          maxRuns: input.maxRuns,
          notifyTarget: input.notifyTarget,
        })
        return createJsonResult(record)
      } catch (error: unknown) {
        return formatErrorAsToolResult(error)
      }
    },
  })
}

function createScheduleListTool(scheduler: AutonomousScheduler): ToolEntry {
  return eraseToolEntry<z.infer<typeof ScheduleListInputSchema>>({
    name: SCHEDULE_LIST_TOOL_NAME,
    description: 'List configured autonomous schedules and their latest run status.',
    inputSchema: ScheduleListInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_SCHEDULE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance: 'Inspect existing schedules with schedule_list before creating duplicates.',
    async execute(input) {
      const items = scheduler
        .listAutomations()
        .filter((item) => input.includeDisabled || item.enabled)
      return createJsonResult({ count: items.length, automations: items })
    },
  })
}

function createScheduleUpdateTool(scheduler: AutonomousScheduler): ToolEntry {
  return eraseToolEntry<z.infer<typeof ScheduleUpdateInputSchema>>({
    name: SCHEDULE_UPDATE_TOOL_NAME,
    description: 'Update an existing autonomous schedule definition or enabled flag.',
    inputSchema: ScheduleUpdateInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [SUPER_AGENT_SCHEDULE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Use schedule_update to pause, resume, or tune an existing schedule outside automated turns.',
    async execute(input) {
      try {
        const updated = await scheduler.patchAutomation(input.id, {
          name: input.name,
          prompt: input.prompt,
          enabled: input.enabled,
          intervalMs: input.intervalMs,
          runAtMs: input.runAtMs,
          cronExpr: input.cronExpr,
          maxSteps: input.maxSteps,
          maxRuns: input.maxRuns,
          notifyTarget: input.notifyTarget,
        })
        return createJsonResult(updated)
      } catch (error: unknown) {
        return formatErrorAsToolResult(error)
      }
    },
  })
}

function createScheduleDeleteTool(scheduler: AutonomousScheduler): ToolEntry {
  return eraseToolEntry<z.infer<typeof ScheduleDeleteInputSchema>>({
    name: SCHEDULE_DELETE_TOOL_NAME,
    description: 'Delete an autonomous schedule permanently by ID.',
    inputSchema: ScheduleDeleteInputSchema,
    readOnly: false,
    destructive: true,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [SUPER_AGENT_SCHEDULE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.SUPER_AGENT,
    guidance: 'Confirm the schedule ID via schedule_list before deleting.',
    async execute(input) {
      const isDeleted = await scheduler.deleteAutomation(input.id)
      if (!isDeleted) {
        return createErrorResult(ToolErrorCode.NOT_FOUND, `Automation not found: ${input.id}`)
      }
      return createJsonResult({ id: input.id, deleted: true })
    },
  })
}

function createSchedulePauseSelfTool(scheduler: AutonomousScheduler): ToolEntry {
  return eraseToolEntry<z.infer<typeof SchedulePauseSelfInputSchema>>({
    name: SCHEDULE_PAUSE_SELF_TOOL_NAME,
    description:
      'Pause the currently running autonomous schedule when its monitoring objective is done.',
    inputSchema: SchedulePauseSelfInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_SCHEDULE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Inside an automation turn, call schedule_pause_self with your own automationId once the condition is permanently satisfied.',
    async execute(input) {
      try {
        const paused = await scheduler.pauseAutomation(input.automationId, input.reason)
        return createJsonResult(paused)
      } catch (error: unknown) {
        return formatErrorAsToolResult(error)
      }
    },
  })
}

/**
 * Build all five autonomous schedule management tools registered under `ToolCategory.SUPER_AGENT`.
 */
export function createScheduleTools(scheduler: AutonomousScheduler): readonly ToolEntry[] {
  return [
    createScheduleCreateTool(scheduler),
    createScheduleListTool(scheduler),
    createScheduleUpdateTool(scheduler),
    createScheduleDeleteTool(scheduler),
    createSchedulePauseSelfTool(scheduler),
  ]
}
