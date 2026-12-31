import {
  AgentEventName,
  type AgentServiceApi,
  type AgentSessionRecord,
  ContentBlockType,
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolGuardAction,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { type Context, type Disposable, generateUuidV7 } from '@elysia-ai/kernel'
import { z } from 'zod'
import { SUPER_AGENT_SESSION_CAPABILITY } from '../capabilities.ts'
import type { SuperAgentStateStore } from '../state-store.ts'
import {
  createErrorResult,
  createJsonResult,
  eraseToolEntry,
  formatErrorAsToolResult,
  isChildSubagentContext,
  SUPER_AGENT_PROFILE_ID,
} from '../tool-helpers.ts'

/** Tool name listing known Agent sessions. */
export const SESSION_LIST_TOOL_NAME = 'session_list' as const
/** Tool name reading recent events from another session. */
export const SESSION_READ_TOOL_NAME = 'session_read' as const
/** Tool name creating a new root Agent session. */
export const SESSION_CREATE_TOOL_NAME = 'session_create' as const
/** Tool name sending a turn message to a target session. */
export const SESSION_SEND_TOOL_NAME = 'session_send' as const
/** Tool name interrupting an active turn on a target session. */
export const SESSION_INTERRUPT_TOOL_NAME = 'session_interrupt' as const

const SESSION_CONTROL_TOOL_NAMES: ReadonlySet<string> = new Set([
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_SEND_TOOL_NAME,
  SESSION_INTERRUPT_TOOL_NAME,
])

const DEFAULT_SESSION_LIST_LIMIT = 50
const MAX_SESSION_LIST_LIMIT = 200
const DEFAULT_READ_EVENTS_LIMIT = 30
const MAX_READ_EVENTS_LIMIT = 200
const MAX_SESSION_LABEL_LENGTH = 120
const MAX_SESSION_MESSAGE_LENGTH = 8_000
const MAX_INTERRUPT_REASON_LENGTH = 500
const DEFAULT_SESSION_PLATFORM = 'super-agent' as const
const DEFAULT_SESSION_BOT_ID = 'super-agent-orchestrator' as const
const SESSION_CONVERSATION_PREFIX = 'super-agent:session:' as const

const SessionListInputSchema = z
  .object({
    limit: z.number().int().min(1).max(MAX_SESSION_LIST_LIMIT).default(DEFAULT_SESSION_LIST_LIMIT),
  })
  .strict()

const SessionReadInputSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    limit: z.number().int().min(1).max(MAX_READ_EVENTS_LIMIT).default(DEFAULT_READ_EVENTS_LIMIT),
  })
  .strict()

const SessionCreateInputSchema = z
  .object({
    label: z.string().trim().min(1).max(MAX_SESSION_LABEL_LENGTH).optional(),
    modelId: z.string().trim().min(1).optional(),
  })
  .strict()

const SessionSendInputSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    message: z.string().trim().min(1).max(MAX_SESSION_MESSAGE_LENGTH),
    profileId: z.string().trim().min(1).optional(),
    modelId: z.string().trim().min(1).optional(),
    waitForCompletion: z.boolean().default(false),
  })
  .strict()

const SessionInterruptInputSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    reason: z.string().trim().max(MAX_INTERRUPT_REASON_LENGTH).optional(),
  })
  .strict()

/**
 * In-memory index of observed session IDs (since `AgentServiceApi` exposes point lookups
 * rather than global session enumeration).
 */
export class SessionTracker {
  private readonly knownSessionIds = new Set<string>()

  /** Record a session ID observed via turn events, automations, goals, or `session_create`. */
  track(sessionId: string): void {
    const trimmed = sessionId.trim()
    if (trimmed.length > 0) {
      this.knownSessionIds.add(trimmed)
    }
  }

  /** Return all tracked session IDs merged with persisted automation/goal session IDs. */
  collectKnownIds(stateStore: SuperAgentStateStore): readonly string[] {
    const ids = new Set<string>(this.knownSessionIds)
    for (const automation of stateStore.listAutomations()) {
      if (automation.dedicatedSessionId !== undefined) ids.add(automation.dedicatedSessionId)
      if (automation.lastSessionId !== undefined) ids.add(automation.lastSessionId)
    }
    for (const goal of stateStore.listGoals()) {
      ids.add(goal.sessionId)
    }
    return [...ids]
  }
}

/**
 * Subscribe to turn lifecycle events to populate {@link SessionTracker}.
 */
export function attachSessionTrackerListeners(ctx: Context, tracker: SessionTracker): Disposable {
  const offStart = ctx.on(AgentEventName.TURN_START, (event) => {
    tracker.track(event.sessionId)
  })
  const offEnd = ctx.on(AgentEventName.TURN_END, (event) => {
    tracker.track(event.sessionId)
  })
  return () => {
    offStart()
    offEnd()
  }
}

/**
 * Register the `tools/pre-execute` root-session guard denying `session_*` tools from
 * child subagent sessions.
 */
export function registerSessionRootGuard(ctx: Context, agent: AgentServiceApi): Disposable {
  return ctx.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
    if (!SESSION_CONTROL_TOOL_NAMES.has(toolCtx.toolName)) {
      return next()
    }
    const isChild = await isChildSubagentContext(agent, toolCtx.sessionId, toolCtx.metadata)
    if (isChild) {
      return {
        action: ToolGuardAction.DENY,
        reason: `Tool "${toolCtx.toolName}" is restricted to root sessions and denied inside child subagents.`,
        errorCode: ToolErrorCode.GUARD_DENIED,
      }
    }
    return next()
  })
}

function createSessionNotFoundError(sessionId: string): ToolExecutionResult {
  return createErrorResult(ToolErrorCode.NOT_FOUND, `Session not found: ${sessionId}`)
}

function formatSessionSummary(
  record: AgentSessionRecord,
  activeTurn: ReturnType<AgentServiceApi['getActiveTurn']>,
) {
  return {
    id: record.id,
    conversationKey: record.conversationKey,
    platform: record.platform,
    channelId: record.channelId,
    parentSessionId: record.parentSessionId,
    modelId: record.modelId,
    status: record.status,
    lastSeq: record.lastSeq,
    updatedAt: record.updatedAt,
    activeTurn,
  }
}

function createSessionListTool(
  agent: AgentServiceApi,
  stateStore: SuperAgentStateStore,
  tracker: SessionTracker,
): ToolEntry {
  return eraseToolEntry<z.infer<typeof SessionListInputSchema>>({
    name: SESSION_LIST_TOOL_NAME,
    description: 'List known root Agent sessions along with active turn status and subagent runs.',
    inputSchema: SessionListInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_SESSION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Use session_list to discover sibling session IDs before calling session_read or session_send.',
    async execute(input, ctx) {
      tracker.track(ctx.sessionId)
      const knownIds = tracker.collectKnownIds(stateStore).slice(0, input.limit)
      const sessions = []
      for (const id of knownIds) {
        const record = await agent.getSession(id)
        if (record === null) continue
        sessions.push(formatSessionSummary(record, agent.getActiveTurn(id)))
      }
      return createJsonResult({
        count: sessions.length,
        sessions,
        subagents: agent.listSubagents(),
      })
    },
  })
}

function createSessionReadTool(agent: AgentServiceApi): ToolEntry {
  return eraseToolEntry<z.infer<typeof SessionReadInputSchema>>({
    name: SESSION_READ_TOOL_NAME,
    description: 'Read the latest persisted events and active turn state of another Agent session.',
    inputSchema: SessionReadInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_SESSION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Use session_read to inspect progress or replies in another session before deciding whether to intervene.',
    async execute(input) {
      const session = await agent.getSession(input.sessionId)
      if (session === null) {
        return createSessionNotFoundError(input.sessionId)
      }
      const eventsPage = await agent.listEvents(input.sessionId, {
        isTail: true,
        limit: input.limit,
      })
      return createJsonResult({
        session,
        activeTurn: agent.getActiveTurn(input.sessionId),
        events: eventsPage.items,
      })
    },
  })
}

function createSessionCreateTool(agent: AgentServiceApi, tracker: SessionTracker): ToolEntry {
  return eraseToolEntry<z.infer<typeof SessionCreateInputSchema>>({
    name: SESSION_CREATE_TOOL_NAME,
    description: 'Create a new independent root Agent session for parallel workstreams.',
    inputSchema: SessionCreateInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [SUPER_AGENT_SESSION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Use session_create to spin up a dedicated root session when isolating an unrelated long-running task.',
    async execute(input, ctx) {
      try {
        const suffix = generateUuidV7()
        const channelId = input.label ?? suffix
        const created = await agent.createSession({
          conversationKey: `${SESSION_CONVERSATION_PREFIX}${channelId}:${suffix}`,
          platform: DEFAULT_SESSION_PLATFORM,
          botId: DEFAULT_SESSION_BOT_ID,
          channelId,
          ownerUserId: ctx.principal.userId,
          modelId: input.modelId,
        })
        tracker.track(created.id)
        return createJsonResult(created)
      } catch (error: unknown) {
        return formatErrorAsToolResult(error)
      }
    },
  })
}

function createSessionSendTool(agent: AgentServiceApi, tracker: SessionTracker): ToolEntry {
  return eraseToolEntry<z.infer<typeof SessionSendInputSchema>>({
    name: SESSION_SEND_TOOL_NAME,
    description: 'Submit a new user instruction turn to another root Agent session.',
    inputSchema: SessionSendInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [SUPER_AGENT_SESSION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Provide a concise, self-contained directive when messaging another session with session_send.',
    async execute(input, ctx) {
      try {
        const targetSession = await agent.getSession(input.sessionId)
        if (targetSession === null) {
          return createSessionNotFoundError(input.sessionId)
        }
        tracker.track(input.sessionId)
        const handle = await agent.submitTurn({
          sessionId: input.sessionId,
          content: [{ type: ContentBlockType.TEXT, text: input.message }],
          principal: ctx.principal,
          profileId: input.profileId ?? SUPER_AGENT_PROFILE_ID,
          modelId: input.modelId,
          metadata: { sourceSessionId: ctx.sessionId, sentBySessionControl: true },
        })
        if (!input.waitForCompletion) {
          return createJsonResult({
            sessionId: handle.sessionId,
            turnId: handle.turnId,
            queued: handle.queued,
          })
        }
        return createJsonResult(await handle.done)
      } catch (error: unknown) {
        return formatErrorAsToolResult(error)
      }
    },
  })
}

function createSessionInterruptTool(agent: AgentServiceApi): ToolEntry {
  return eraseToolEntry<z.infer<typeof SessionInterruptInputSchema>>({
    name: SESSION_INTERRUPT_TOOL_NAME,
    description: 'Cancel any active turn running on the target Agent session.',
    inputSchema: SessionInterruptInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [SUPER_AGENT_SESSION_CAPABILITY],
    needsApproval: ToolApprovalPolicy.AUTO,
    category: ToolCategory.SUPER_AGENT,
    guidance: 'Use session_interrupt to stop a stuck or superseded session turn cleanly.',
    async execute(input) {
      try {
        const isCancelled = await agent.cancelSession(input.sessionId, input.reason)
        return createJsonResult({ sessionId: input.sessionId, cancelled: isCancelled })
      } catch (error: unknown) {
        return formatErrorAsToolResult(error)
      }
    },
  })
}

/**
 * Build all five cross-session orchestration tools registered under `ToolCategory.SUPER_AGENT`.
 */
export function createSessionControlTools(
  agent: AgentServiceApi,
  stateStore: SuperAgentStateStore,
  tracker: SessionTracker,
): readonly ToolEntry[] {
  return [
    createSessionListTool(agent, stateStore, tracker),
    createSessionReadTool(agent),
    createSessionCreateTool(agent, tracker),
    createSessionSendTool(agent, tracker),
    createSessionInterruptTool(agent),
  ]
}
