import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  type ToolExecutionResult,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { z } from 'zod'
import { HARNESS_INTERACTION_CAPABILITY } from '../capabilities.ts'
import { createTextResult } from '../tool-helpers.ts'

const TODO_STATUS_VALUES = ['pending', 'in_progress', 'completed'] as const
const TODO_PRIORITY_VALUES = ['high', 'medium', 'low'] as const

/** Schema for a single checklist item stored by `todo_write`. */
export const TodoItemSchema = z
  .object({
    id: z.string().min(1),
    content: z.string().min(1),
    status: z.enum(TODO_STATUS_VALUES),
    priority: z.enum(TODO_PRIORITY_VALUES).optional(),
  })
  .strict()

/** Parsed checklist item type. */
export type TodoItem = z.infer<typeof TodoItemSchema>

const TODO_STATUS_ICON: Readonly<Record<TodoItem['status'], string>> = Object.freeze({
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
})

/** Input schema for `todo_write`. */
export const TodoWriteInputSchema = z
  .object({
    todos: z.array(TodoItemSchema),
  })
  .strict()

/** Parsed input for `todo_write`. */
export type TodoWriteInput = z.infer<typeof TodoWriteInputSchema>

/** Input schema for `enter_plan_mode`. */
export const EnterPlanModeInputSchema = z
  .object({
    reason: z.string().optional().describe('Why switching to plan mode helps this task'),
  })
  .strict()

/** Parsed input for `enter_plan_mode`. */
export type EnterPlanModeInput = z.infer<typeof EnterPlanModeInputSchema>

/** Input schema for `exit_plan_mode`. */
export const ExitPlanModeInputSchema = z
  .object({
    title: z.string().min(1).describe('Short title for the proposed implementation plan'),
    summary: z.string().min(1).describe('Concise summary of the plan and tradeoffs'),
    steps: z.array(z.string().min(1)).min(1).describe('Ordered execution steps for review'),
  })
  .strict()

/** Parsed input for `exit_plan_mode`. */
export type ExitPlanModeInput = z.infer<typeof ExitPlanModeInputSchema>

/** Single clarifying question schema for `ask_user_question`. */
export const UserQuestionItemSchema = z
  .object({
    id: z.string().min(1),
    question: z.string().min(1),
    options: z.array(z.string().min(1)).min(1),
    isMultiSelect: z.boolean().optional(),
  })
  .strict()

/** Input schema for `ask_user_question`. */
export const AskUserQuestionInputSchema = z
  .object({
    questions: z.array(UserQuestionItemSchema).min(1),
  })
  .strict()

/** Parsed input for `ask_user_question`. */
export type AskUserQuestionInput = z.infer<typeof AskUserQuestionInputSchema>

/** Per-session in-memory checklist store used by `todo_write`. */
export class SessionTodoStore {
  private readonly itemsBySession = new Map<string, readonly TodoItem[]>()

  /** Replace the checklist snapshot for `sessionId`. */
  setTodos(sessionId: string, todos: readonly TodoItem[]): void {
    this.itemsBySession.set(sessionId, todos)
  }

  /** Read the current checklist snapshot for `sessionId`. */
  getTodos(sessionId: string): readonly TodoItem[] {
    return this.itemsBySession.get(sessionId) ?? []
  }
}

/** Create the `todo_write` checklist tool. */
export function createTodoWriteTool(store: SessionTodoStore): ToolEntry<TodoWriteInput> {
  return {
    name: 'todo_write',
    description: 'Create or replace the structured task checklist for the current session.',
    inputSchema: TodoWriteInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_INTERACTION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `todo_write` on multi-step tasks to track progress cleanly. Keep at most one item `in_progress` and mark items `completed` immediately once verified.',
    tags: ['harness', 'interaction', 'todo'],
    async execute(input, ctx): Promise<ToolExecutionResult> {
      store.setTodos(ctx.sessionId, input.todos)
      const lines = input.todos.map(
        (item) =>
          `${TODO_STATUS_ICON[item.status]} ${item.content}${item.priority !== undefined ? ` (${item.priority})` : ''}`,
      )
      return createTextResult(lines.length > 0 ? lines.join('\n') : 'Todo list cleared.', {
        kind: 'todo_list',
        todos: input.todos,
      })
    },
  }
}

/** Create the `enter_plan_mode` tool signaling transition to read-only planning mode. */
export function createEnterPlanModeTool(): ToolEntry<EnterPlanModeInput> {
  return {
    name: 'enter_plan_mode',
    description: 'Request switching the session into read-only Plan mode before making edits.',
    inputSchema: EnterPlanModeInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_INTERACTION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `enter_plan_mode` when a request is ambiguous or high-impact and benefits from exploring and presenting a plan before editing files.',
    tags: ['harness', 'interaction', 'plan'],
    async execute(input): Promise<ToolExecutionResult> {
      const text =
        input.reason !== undefined && input.reason.length > 0
          ? `Entering plan mode: ${input.reason}`
          : 'Entering plan mode. Inspect the workspace with read-only tools and submit your plan using `exit_plan_mode`.'
      return createTextResult(text, {
        kind: 'plan_transition',
        targetMode: 'plan',
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      })
    },
  }
}

/** Create the `exit_plan_mode` tool that presents a markdown plan and stops the turn for review. */
export function createExitPlanModeTool(): ToolEntry<ExitPlanModeInput> {
  return {
    name: 'exit_plan_mode',
    description:
      'Present a structured implementation plan for user review and pause turn execution awaiting approval.',
    inputSchema: ExitPlanModeInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_INTERACTION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    stopTurnOnSuccess: true,
    category: ToolCategory.HARNESS,
    guidance:
      'Call `exit_plan_mode` once your research is complete and you have a concrete step-by-step plan. Execution pauses automatically so the user can approve and proceed.',
    tags: ['harness', 'interaction', 'plan'],
    async execute(input): Promise<ToolExecutionResult> {
      const stepLines = input.steps.map((step, index) => `${String(index + 1)}. ${step}`)
      const markdown = `## ${input.title}\n\n${input.summary}\n\n### Steps\n${stepLines.join('\n')}`
      return createTextResult(markdown, {
        kind: 'plan_transition',
        targetMode: 'default',
        title: input.title,
        summary: input.summary,
        steps: input.steps,
      })
    },
  }
}

/** Create the `ask_user_question` tool pausing the turn so the user can pick options. */
export function createAskUserQuestionTool(): ToolEntry<AskUserQuestionInput> {
  return {
    name: 'ask_user_question',
    description:
      'Ask the user one or more structured clarifying questions and pause the turn until answered.',
    inputSchema: AskUserQuestionInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [HARNESS_INTERACTION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    stopTurnOnSuccess: true,
    category: ToolCategory.HARNESS,
    guidance:
      'Use `ask_user_question` when critical user preferences or decisions cannot be inferred from the codebase or request. Provide concise, actionable options.',
    tags: ['harness', 'interaction', 'question'],
    async execute(input): Promise<ToolExecutionResult> {
      const formatted = input.questions.map((item, idx) => {
        const optionLines = item.options.map((opt) => `  - ${opt}`)
        const modeHint = item.isMultiSelect === true ? ' (multi-select)' : ''
        return `${String(idx + 1)}. ${item.question}${modeHint}\n${optionLines.join('\n')}`
      })
      return createTextResult(formatted.join('\n\n'), {
        kind: 'ask_user_question',
        questions: input.questions,
      })
    },
  }
}
