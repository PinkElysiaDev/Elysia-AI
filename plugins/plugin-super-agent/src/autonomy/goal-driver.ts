import {
  AgentEventName,
  type AgentServiceApi,
  type AgentTurnEndEvent,
  ContentBlockType,
  ToolApprovalMode,
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { type Context, type Disposable, generateUuidV7 } from '@elysia-ai/kernel'
import { z } from 'zod'
import { SUPER_AGENT_GOAL_CAPABILITY } from '../capabilities.ts'
import { MAX_GOAL_ROUNDS, MIN_GOAL_ROUNDS, type SuperAgentConfig } from '../config.ts'
import type {
  AutonomousGoalRecord,
  AutonomousGoalStatus,
  SuperAgentStateStore,
} from '../state-store.ts'
import {
  AUTONOMOUS_GOAL_STATUSES,
  createErrorResult,
  createJsonResult,
  eraseToolEntry,
  formatErrorAsToolResult,
  RUN_STATUS_OK,
  SUPER_AGENT_PROFILE_ID,
  SUPER_AGENT_SYSTEM_PRINCIPAL,
  TURN_PHASE_COMPLETED,
  truncateSummary,
} from '../tool-helpers.ts'

/** Tool name creating a new multi-round autonomous goal for the current session. */
export const GOAL_CREATE_TOOL_NAME = 'goal_create' as const
/** Tool name inspecting a specific autonomous goal by ID. */
export const GOAL_GET_TOOL_NAME = 'goal_get' as const
/** Tool name listing autonomous goals. */
export const GOAL_LIST_TOOL_NAME = 'goal_list' as const
/** Tool name updating a goal's status or appending a progress note. */
export const GOAL_UPDATE_TOOL_NAME = 'goal_update' as const

const DEFAULT_GOAL_CONTINUATION_DELAY_MS = 250
const MAX_GOAL_TITLE_LENGTH = 160
const MAX_GOAL_OBJECTIVE_LENGTH = 4_000
const MAX_PROGRESS_NOTE_LENGTH = 1_000
const GOAL_DRIVER_TURN_FLAG_KEY = 'isGoalDriverTurn' as const
const GOAL_STATUS_ACTIVE = 'active' as const
const GOAL_STATUS_PAUSED = 'paused' as const
const REPORT_SOURCE_GOAL = 'goal' as const
const MAX_ROUNDS_PAUSED_NOTE = 'Paused after reaching maxRounds ceiling.'
const LOGGER_SCOPE = 'super-agent:goal-driver' as const

const GoalCreateInputSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(MAX_GOAL_TITLE_LENGTH)
      .describe('Short title for the multi-round goal'),
    objective: z
      .string()
      .trim()
      .min(1)
      .max(MAX_GOAL_OBJECTIVE_LENGTH)
      .describe('Concrete verification criteria and end state required to finish the goal'),
    maxRounds: z.number().int().min(MIN_GOAL_ROUNDS).max(MAX_GOAL_ROUNDS).optional(),
  })
  .strict()

const GoalGetInputSchema = z
  .object({
    goalId: z.string().trim().min(1),
  })
  .strict()

const GoalListInputSchema = z
  .object({
    sessionId: z.string().trim().min(1).optional(),
    onlyCurrentSession: z.boolean().default(false),
  })
  .strict()

const GoalUpdateInputSchema = z
  .object({
    goalId: z.string().trim().min(1),
    status: z.enum(AUTONOMOUS_GOAL_STATUSES).optional(),
    progressNote: z.string().trim().min(1).max(MAX_PROGRESS_NOTE_LENGTH).optional(),
  })
  .strict()

/** Options controlling {@link GoalDriver}. */
export interface GoalDriverOptions {
  readonly ctx: Context
  readonly agent: AgentServiceApi
  readonly stateStore: SuperAgentStateStore
  readonly getConfig: () => SuperAgentConfig
  readonly continuationDelayMs?: number
  readonly now?: () => number
}

function formatGoalContinuationPrompt(goal: AutonomousGoalRecord, round: number): string {
  return `[Goal Round ${String(round)}/${String(goal.maxRounds)}: ${goal.title}] Continue working toward the objective or call goal_update with status="completed" once verified.\n\nObjective: ${goal.objective}`
}

/**
 * Multi-round goal continuation driver listening on `agent/turn-end`.
 * Pauses immediately on user aborts, errors, or pending approvals.
 */
export class GoalDriver {
  private readonly ctx: Context
  private readonly agent: AgentServiceApi
  private readonly stateStore: SuperAgentStateStore
  private readonly getConfig: () => SuperAgentConfig
  private readonly continuationDelayMs: number
  private readonly now: () => number
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private isDisposed = false

  constructor(options: GoalDriverOptions) {
    this.ctx = options.ctx
    this.agent = options.agent
    this.stateStore = options.stateStore
    this.getConfig = options.getConfig
    this.continuationDelayMs = options.continuationDelayMs ?? DEFAULT_GOAL_CONTINUATION_DELAY_MS
    this.now = options.now ?? Date.now
  }

  /** Subscribe to `agent/turn-start` and `agent/turn-end` lifecycle events. */
  start(): Disposable {
    const offStart = this.ctx.on(AgentEventName.TURN_START, (event) => {
      if (event.metadata?.[GOAL_DRIVER_TURN_FLAG_KEY] === true) return
      this.clearPendingTimer(event.sessionId)
    })
    const offEnd = this.ctx.on(AgentEventName.TURN_END, async (event) => {
      await this.handleTurnEnd(event)
    })
    return () => {
      this.isDisposed = true
      offStart()
      offEnd()
      for (const timer of this.pendingTimers.values()) {
        clearTimeout(timer)
      }
      this.pendingTimers.clear()
    }
  }

  /** Create a new active multi-round goal bound to `sessionId`. */
  async createGoal(input: {
    readonly sessionId: string
    readonly title: string
    readonly objective: string
    readonly maxRounds?: number
  }): Promise<AutonomousGoalRecord> {
    const nowMs = this.now()
    const goal: AutonomousGoalRecord = {
      id: generateUuidV7(),
      title: input.title,
      objective: input.objective,
      sessionId: input.sessionId,
      status: GOAL_STATUS_ACTIVE,
      currentRound: 0,
      maxRounds: input.maxRounds ?? this.getConfig().defaultMaxGoalRounds,
      progressNotes: [],
      createdAt: nowMs,
      updatedAt: nowMs,
    }
    return this.stateStore.upsertGoal(goal)
  }

  /** Update a goal's status and/or append a concise progress note. */
  async updateGoal(input: {
    readonly goalId: string
    readonly status?: AutonomousGoalStatus
    readonly progressNote?: string
  }): Promise<AutonomousGoalRecord> {
    const existing = this.stateStore.getGoal(input.goalId)
    if (existing === undefined) {
      throw new Error(`Goal not found: ${input.goalId}`)
    }
    const nextStatus = input.status ?? existing.status
    if (nextStatus !== GOAL_STATUS_ACTIVE) {
      this.clearPendingTimer(existing.sessionId)
    }
    const nextNotes =
      input.progressNote !== undefined
        ? [...existing.progressNotes, truncateSummary(input.progressNote)]
        : [...existing.progressNotes]
    return this.stateStore.upsertGoal({
      ...existing,
      status: nextStatus,
      progressNotes: nextNotes,
      updatedAt: this.now(),
    })
  }

  private isDriverEnabled(): boolean {
    return !this.isDisposed && this.getConfig().enableGoalDriver
  }

  private async hasPendingApprovals(sessionId: string): Promise<boolean> {
    const pendingApprovals = await this.agent.listPendingApprovals({ sessionId })
    return pendingApprovals.length > 0
  }

  private clearPendingTimer(sessionId: string): void {
    const timer = this.pendingTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.pendingTimers.delete(sessionId)
  }

  private async handleTurnEnd(event: AgentTurnEndEvent): Promise<void> {
    if (!this.isDriverEnabled()) return
    const goal = this.stateStore.findActiveGoalForSession(event.sessionId)
    if (goal === undefined) return

    this.clearPendingTimer(event.sessionId)

    if (event.outcome.finalPhase !== TURN_PHASE_COMPLETED) {
      await this.pauseGoalOnAbnormalEnd(goal, event.outcome.finalPhase, event.outcome.errorMessage)
      return
    }
    if (goal.currentRound >= goal.maxRounds) {
      await this.stateStore.upsertGoal({
        ...goal,
        status: GOAL_STATUS_PAUSED,
        progressNotes: [...goal.progressNotes, MAX_ROUNDS_PAUSED_NOTE],
        updatedAt: this.now(),
      })
      return
    }
    if (await this.hasPendingApprovals(event.sessionId)) return

    const timer = setTimeout(() => {
      this.pendingTimers.delete(event.sessionId)
      void this.dispatchNextRound(goal.id).catch((error: unknown) => {
        this.ctx
          .logger(LOGGER_SCOPE)
          .warn({ err: error, goalId: goal.id }, 'goal round dispatch failed')
      })
    }, this.continuationDelayMs)
    timer.unref?.()
    this.pendingTimers.set(event.sessionId, timer)
  }

  private async pauseGoalOnAbnormalEnd(
    goal: AutonomousGoalRecord,
    finalPhase: string,
    errorMessage: string | undefined,
  ): Promise<void> {
    const errorSuffix = errorMessage !== undefined ? `: ${errorMessage}` : ''
    const note = truncateSummary(
      `Auto-paused after turn ended with phase="${finalPhase}"${errorSuffix}`,
    )
    await this.stateStore.upsertGoal({
      ...goal,
      status: GOAL_STATUS_PAUSED,
      progressNotes: [...goal.progressNotes, note],
      updatedAt: this.now(),
    })
  }

  private async dispatchNextRound(goalId: string): Promise<void> {
    if (!this.isDriverEnabled()) return
    const goal = this.stateStore.getGoal(goalId)
    if (goal === undefined || goal.status !== GOAL_STATUS_ACTIVE) return
    if (goal.currentRound >= goal.maxRounds) return
    if (await this.hasPendingApprovals(goal.sessionId)) return

    const nextRound = goal.currentRound + 1
    const updated = await this.stateStore.upsertGoal({
      ...goal,
      currentRound: nextRound,
      updatedAt: this.now(),
    })

    const handle = await this.agent.submitTurn({
      sessionId: updated.sessionId,
      content: [
        { type: ContentBlockType.TEXT, text: formatGoalContinuationPrompt(updated, nextRound) },
      ],
      principal: SUPER_AGENT_SYSTEM_PRINCIPAL,
      profileId: SUPER_AGENT_PROFILE_ID,
      maxSteps: this.getConfig().defaultMaxAutonomousSteps,
      approvalMode: ToolApprovalMode.AUTO_APPROVE,
      metadata: {
        [GOAL_DRIVER_TURN_FLAG_KEY]: true,
        goalId: updated.id,
        goalRound: nextRound,
      },
    })

    await this.stateStore.appendReport({
      sourceKind: REPORT_SOURCE_GOAL,
      sourceId: updated.id,
      title: `${updated.title} (Round ${String(nextRound)}/${String(updated.maxRounds)})`,
      sessionId: updated.sessionId,
      turnId: handle.turnId,
      summary: `Dispatched autonomous goal round ${String(nextRound)}/${String(updated.maxRounds)}`,
      status: RUN_STATUS_OK,
      createdAt: this.now(),
    })
  }
}

function createGoalCreateTool(goalDriver: GoalDriver): ToolEntry {
  return eraseToolEntry<z.infer<typeof GoalCreateInputSchema>>({
    name: GOAL_CREATE_TOOL_NAME,
    description:
      'Create a multi-round autonomous goal bound to the current session so subsequent rounds continue automatically until verified complete.',
    inputSchema: GoalCreateInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_GOAL_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Use goal_create for complex multi-step objectives requiring iterative verification across turns. Always conclude with goal_update(status="completed").',
    async execute(input, ctx) {
      const record = await goalDriver.createGoal({
        sessionId: ctx.sessionId,
        title: input.title,
        objective: input.objective,
        maxRounds: input.maxRounds,
      })
      return createJsonResult(record)
    },
  })
}

function createGoalGetTool(stateStore: SuperAgentStateStore): ToolEntry {
  return eraseToolEntry<z.infer<typeof GoalGetInputSchema>>({
    name: GOAL_GET_TOOL_NAME,
    description: 'Fetch a persisted autonomous goal and its progress notes by goal ID.',
    inputSchema: GoalGetInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_GOAL_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Use goal_get to review objective criteria and prior progress notes before continuing.',
    async execute(input) {
      const goal = stateStore.getGoal(input.goalId)
      if (goal === undefined) {
        return createErrorResult(ToolErrorCode.NOT_FOUND, `Goal not found: ${input.goalId}`)
      }
      return createJsonResult(goal)
    },
  })
}

function createGoalListTool(stateStore: SuperAgentStateStore): ToolEntry {
  return eraseToolEntry<z.infer<typeof GoalListInputSchema>>({
    name: GOAL_LIST_TOOL_NAME,
    description:
      'List tracked multi-round autonomous goals across sessions or for the current session.',
    inputSchema: GoalListInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_GOAL_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance: 'Check active goals with goal_list before creating overlapping goals.',
    async execute(input, ctx) {
      const sessionFilter = input.onlyCurrentSession ? ctx.sessionId : input.sessionId
      const goals = stateStore.listGoals(sessionFilter)
      return createJsonResult({ count: goals.length, goals })
    },
  })
}

function createGoalUpdateTool(goalDriver: GoalDriver): ToolEntry {
  return eraseToolEntry<z.infer<typeof GoalUpdateInputSchema>>({
    name: GOAL_UPDATE_TOOL_NAME,
    description:
      'Update an autonomous goal status (active, paused, completed, cancelled) and/or append a progress note.',
    inputSchema: GoalUpdateInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_GOAL_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Call goal_update with status="completed" once all objective verification criteria pass.',
    async execute(input) {
      try {
        const updated = await goalDriver.updateGoal({
          goalId: input.goalId,
          status: input.status,
          progressNote: input.progressNote,
        })
        return createJsonResult(updated)
      } catch (error: unknown) {
        return formatErrorAsToolResult(error)
      }
    },
  })
}

/** Build the four long-horizon goal tools registered under `ToolCategory.SUPER_AGENT`. */
export function createGoalTools(
  goalDriver: GoalDriver,
  stateStore: SuperAgentStateStore,
): readonly ToolEntry[] {
  return [
    createGoalCreateTool(goalDriver),
    createGoalGetTool(stateStore),
    createGoalListTool(stateStore),
    createGoalUpdateTool(goalDriver),
  ]
}
