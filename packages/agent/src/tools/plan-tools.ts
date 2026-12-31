import { EventSurface } from '@elysia-ai/database'
import { isPlainRecord } from '@elysia-ai/kernel'
import { z } from 'zod'
import { ContentBlockType } from '../llm/types.ts'
import type { EventAppender } from '../session/store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  PlanResolution,
  type PlanResolvedPayload,
  type PlanSubmittedPayload,
} from '../session/types.ts'
import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolRiskLevel,
  TurnExecutionMode,
} from './types.ts'

/** Canonical registered name of the built-in tool entering read-only Plan mode. */
export const ENTER_PLAN_MODE_TOOL_NAME = 'enter_plan_mode' as const

/** Canonical registered name of the built-in tool submitting a Markdown plan for user approval. */
export const EXIT_PLAN_MODE_TOOL_NAME = 'exit_plan_mode' as const

/** Metadata discriminator emitted by `enter_plan_mode` tool results. */
export const PLAN_TRANSITION_METADATA_KIND = 'plan_transition' as const

/** Metadata discriminator emitted by `exit_plan_mode` tool results. */
export const PLAN_SUBMITTED_METADATA_KIND = 'plan_submitted' as const

const MAX_PLAN_REASON_CHARS = 400
const MAX_PLAN_TITLE_CHARS = 120
const MAX_PLAN_BODY_CHARS = 40_000
const MIN_PLAN_TEXT_CHARS = 1
const PLAN_TOOL_TAGS: readonly string[] = Object.freeze(['plan', 'workflow'])
const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set(Object.values(TurnExecutionMode))

/** Event types defining the persisted plan submission/resolution lifecycle. */
export const PLAN_LIFECYCLE_EVENT_TYPES: readonly AgentEventType[] = Object.freeze([
  AgentEventType.PLAN_SUBMITTED,
  AgentEventType.PLAN_RESOLVED,
])

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function createPlanToolResult(
  text: string,
  options: {
    readonly ok: boolean
    readonly errorCode?: string
    readonly isRetryable?: boolean
    readonly metadata?: Readonly<Record<string, unknown>>
  },
): ToolExecutionResult {
  return Object.freeze({
    ok: options.ok,
    ...(options.errorCode !== undefined ? { errorCode: options.errorCode } : {}),
    ...(options.isRetryable !== undefined ? { isRetryable: options.isRetryable } : {}),
    content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text })]),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
  })
}

/**
 * Zod v4 input schema for {@link createEnterPlanModeTool}.
 */
export const EnterPlanModeInputSchema = z.object({
  reason: z.string().max(MAX_PLAN_REASON_CHARS).optional().describe('进入只读规划模式的简要原因'),
})

/** Validated argument type for `enter_plan_mode`. */
export type EnterPlanModeInput = z.infer<typeof EnterPlanModeInputSchema>

/**
 * Zod v4 input schema for {@link createExitPlanModeTool}.
 */
export const ExitPlanModeInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(MIN_PLAN_TEXT_CHARS)
    .max(MAX_PLAN_TITLE_CHARS)
    .describe('计划书简明标题'),
  plan: z
    .string()
    .trim()
    .min(MIN_PLAN_TEXT_CHARS)
    .max(MAX_PLAN_BODY_CHARS)
    .describe('完整的 Markdown 实施计划正文（包含目标、涉及文件、具体改动步骤与验证方式）'),
})

/** Validated argument type for `exit_plan_mode`. */
export type ExitPlanModeInput = z.infer<typeof ExitPlanModeInputSchema>

/**
 * Snapshot of a `plan.submitted` event paired with its persisted sequence number.
 */
export interface SubmittedPlanSnapshot extends PlanSubmittedPayload {
  readonly seq: number
}

/**
 * Create the built-in read-only `enter_plan_mode` tool enabling live intra-turn transitions
 * into Plan mode before tackling complex multi-file or architectural tasks.
 *
 * @returns Ready-to-register {@link ToolEntry} named `enter_plan_mode`.
 */
export function createEnterPlanModeTool(): ToolEntry<EnterPlanModeInput, EnterPlanModeInput> {
  return {
    name: ENTER_PLAN_MODE_TOOL_NAME,
    description:
      'Switch the current turn into read-only Plan mode so you can inspect the codebase safely and submit a structured Markdown implementation plan for user approval via exit_plan_mode before making edits.',
    inputSchema: EnterPlanModeInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([]),
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: false,
    category: ToolCategory.CORE,
    tags: PLAN_TOOL_TAGS,
    guidance:
      '面对复杂多文件改造或架构调整任务时，先调用 enter_plan_mode 进入只读规划模式，完成调研后再调用 exit_plan_mode 提交完整 Markdown 计划等待用户批准。',
    async execute(input, ctx): Promise<ToolExecutionResult> {
      const reason = input.reason?.trim()
      if (ctx.executionMode === TurnExecutionMode.PLAN) {
        return createPlanToolResult(
          'Already in Plan mode. Research read-only and call exit_plan_mode({ title, plan }) when ready.',
          {
            ok: true,
            metadata: Object.freeze({
              kind: PLAN_TRANSITION_METADATA_KIND,
              targetMode: TurnExecutionMode.PLAN,
              isAlreadyActive: true,
            }),
          },
        )
      }

      return createPlanToolResult(
        'Entered Plan mode (read-only). Mutating tools are now disabled. Inspect the codebase, clarify ambiguities if needed, then call exit_plan_mode({ title, plan }) with the complete Markdown plan.',
        {
          ok: true,
          metadata: Object.freeze({
            kind: PLAN_TRANSITION_METADATA_KIND,
            targetMode: TurnExecutionMode.PLAN,
            ...(reason ? { reason } : {}),
          }),
        },
      )
    },
  }
}

/**
 * Create the built-in read-only `exit_plan_mode` tool that submits a complete Markdown
 * implementation plan for user approval and stops the active turn on success.
 *
 * @returns Ready-to-register {@link ToolEntry} named `exit_plan_mode`.
 */
export function createExitPlanModeTool(): ToolEntry<ExitPlanModeInput, ExitPlanModeInput> {
  return {
    name: EXIT_PLAN_MODE_TOOL_NAME,
    description:
      'Submit the complete Markdown implementation plan while in Plan mode and pause execution until the user approves it.',
    inputSchema: ExitPlanModeInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([]),
    needsApproval: ToolApprovalPolicy.NEVER,
    stopTurnOnSuccess: true,
    deferred: false,
    category: ToolCategory.CORE,
    tags: PLAN_TOOL_TAGS,
    guidance:
      '处于只读规划模式并完成调研后，必须调用 exit_plan_mode({ title, plan }) 提交完整 Markdown 计划书等待用户确认；严禁在非规划模式下调用 exit_plan_mode。',
    async execute(input, ctx): Promise<ToolExecutionResult> {
      if (ctx.executionMode !== TurnExecutionMode.PLAN) {
        return createPlanToolResult('exit_plan_mode can only be called while in Plan mode.', {
          ok: false,
          errorCode: ToolErrorCode.INVALID_INPUT,
          isRetryable: false,
        })
      }

      return createPlanToolResult(
        `Plan "${input.title}" submitted and awaiting user approval before execution.`,
        {
          ok: true,
          metadata: Object.freeze({
            kind: PLAN_SUBMITTED_METADATA_KIND,
            planId: ctx.toolCallId,
            title: input.title,
            plan: input.plan,
          }),
        },
      )
    },
  }
}

/**
 * Create both built-in plan mode lifecycle tools (`enter_plan_mode` and `exit_plan_mode`).
 *
 * @returns Frozen ordered array containing `enter_plan_mode` and `exit_plan_mode`.
 */
export function createBuiltinPlanTools(): readonly ToolEntry[] {
  return Object.freeze([
    createEnterPlanModeTool() as unknown as ToolEntry,
    createExitPlanModeTool() as unknown as ToolEntry,
  ])
}

/**
 * Extract the validated {@link SubmittedPlanSnapshot} from a `plan.submitted` event record.
 *
 * @param event - Persisted event record to inspect.
 * @returns Parsed snapshot, or `null` when the record is not a valid `plan.submitted` event.
 */
export function parseSubmittedPlanEvent(event: AgentEventRecord): SubmittedPlanSnapshot | null {
  if (event.type !== AgentEventType.PLAN_SUBMITTED || !isPlainRecord(event.payload)) {
    return null
  }
  const { planId, title, plan } = event.payload
  if (!isNonEmptyString(planId) || !isNonEmptyString(title) || !isNonEmptyString(plan)) {
    return null
  }
  return Object.freeze({ seq: event.seq, planId, title, plan })
}

/**
 * Collect all `planId` values that have been submitted without a matching `plan.resolved` event.
 *
 * @param events - Ordered persisted session events covering `plan.submitted` and `plan.resolved`.
 * @returns Ordered list of unresolved `planId` identifiers.
 */
export function listUnresolvedPlanIdsFromEvents(
  events: readonly AgentEventRecord[],
): readonly string[] {
  const resolvedIds = new Set<string>()
  for (const event of events) {
    if (event.type !== AgentEventType.PLAN_RESOLVED || !isPlainRecord(event.payload)) continue
    const planId = event.payload.planId
    if (isNonEmptyString(planId)) {
      resolvedIds.add(planId)
    }
  }

  const unresolved: string[] = []
  const seen = new Set<string>()
  for (const event of events) {
    const submitted = parseSubmittedPlanEvent(event)
    if (!submitted || resolvedIds.has(submitted.planId) || seen.has(submitted.planId)) continue
    seen.add(submitted.planId)
    unresolved.push(submitted.planId)
  }
  return Object.freeze(unresolved)
}

/**
 * Resolve the latest persisted {@link TurnExecutionMode} from `session.mode_changed` events.
 *
 * @param events - Persisted session events ordered ascending by `seq`.
 * @returns Latest recorded execution mode, or `undefined` when no mode change event exists.
 */
export function resolveLatestExecutionModeFromEvents(
  events: readonly AgentEventRecord[],
): TurnExecutionMode | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== AgentEventType.SESSION_MODE_CHANGED || !isPlainRecord(event.payload)) {
      continue
    }
    const mode = event.payload.executionMode
    if (typeof mode === 'string' && VALID_EXECUTION_MODES.has(mode)) {
      return mode as TurnExecutionMode
    }
  }
  return undefined
}

/**
 * Mark every unresolved `plan.submitted` snapshot in a session as `superseded`.
 *
 * @param appender - Append-only event store backing the session.
 * @param sessionId - Target persisted session identifier.
 * @param turnId - Turn identifier attributing the `plan.resolved` audit records.
 * @param resolvedAt - UTC millisecond timestamp recorded on each resolution payload.
 * @param stepId - Optional step identifier when triggered inside a tool execution step.
 * @returns List of `planId` values marked `superseded`.
 */
export async function supersedePendingSessionPlans(
  appender: EventAppender,
  sessionId: string,
  turnId: string,
  resolvedAt: number,
  stepId: string | null = null,
): Promise<readonly string[]> {
  const planEvents = await appender.loadEventsByTypes(sessionId, PLAN_LIFECYCLE_EVENT_TYPES)
  const unresolvedIds = listUnresolvedPlanIdsFromEvents(planEvents)
  if (unresolvedIds.length === 0) {
    return Object.freeze([])
  }

  const batch = unresolvedIds.map((planId) => {
    const payload: PlanResolvedPayload = {
      planId,
      resolution: PlanResolution.SUPERSEDED,
      resolvedAt,
    }
    return {
      sessionId,
      turnId,
      stepId,
      type: AgentEventType.PLAN_RESOLVED,
      surface: EventSurface.APPEND,
      payload: payload as unknown as Readonly<Record<string, unknown>>,
      createdAt: resolvedAt,
    }
  })
  await appender.appendBatchInSession(sessionId, batch)
  return unresolvedIds
}
