import {
  type AgentEventRecord,
  type AgentServiceApi,
  ContentBlockType,
  type PrincipalRef,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
} from '@elysia-ai/agent'
import type { Context, Disposable } from '@elysia-ai/kernel'
import { z } from 'zod'

/** Canonical Agent profile identifier owned by `@elysia-ai/plugin-super-agent`. */
export const SUPER_AGENT_PROFILE_ID = 'super-agent' as const

/** Privileged system principal used when dispatching autonomous schedule or goal turns. */
export const SUPER_AGENT_SYSTEM_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'system:super-agent',
  displayName: 'Super Agent',
  role: 'admin',
  isAdmin: true,
})

/** Metadata flag marking turns dispatched by {@link AutonomousScheduler}. */
export const AUTOMATION_TURN_FLAG_KEY = 'isAutomationTurn' as const

/** Metadata key carrying the owning automation ID during automation turns. */
export const AUTOMATION_ID_METADATA_KEY = 'automationId' as const

/** Cordis lifecycle event emitted when optional services mount or unmount. */
export const INTERNAL_SERVICE_EVENT = 'internal/service' as const

/** Terminal phase indicating a turn finished normally without abort or error. */
export const TURN_PHASE_COMPLETED = 'completed' as const

/** Run status recorded for successful autonomous turns or reports. */
export const RUN_STATUS_OK = 'ok' as const

/** Run status recorded for failed autonomous turns or diagnostic error reports. */
export const RUN_STATUS_ERROR = 'error' as const

/** Supported cadence values for autonomous schedules. */
export const AUTOMATION_SCHEDULE_KINDS = ['interval', 'once', 'cron'] as const

/** Supported session execution modes for autonomous schedules. */
export const AUTOMATION_SESSION_MODES = ['dedicated', 'fresh'] as const

/** Supported lifecycle states for multi-round autonomous goals. */
export const AUTONOMOUS_GOAL_STATUSES = ['active', 'paused', 'completed', 'cancelled'] as const

const MS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const MAX_AUTOMATION_INTERVAL_DAYS = 30

/** Minimum repeat interval allowed for interval automations (10 seconds). */
export const MIN_AUTOMATION_INTERVAL_MS = 10_000

/** Maximum repeat interval allowed for interval automations (30 days). */
export const MAX_AUTOMATION_INTERVAL_MS =
  MAX_AUTOMATION_INTERVAL_DAYS *
  HOURS_PER_DAY *
  MINUTES_PER_HOUR *
  SECONDS_PER_MINUTE *
  MS_PER_SECOND

/** Minimum total run cap allowed for an automation. */
export const MIN_AUTOMATION_RUNS = 1

/** Maximum total run cap allowed for an automation. */
export const MAX_AUTOMATION_RUNS = 10_000

/** Maximum character length for an automation display name. */
export const MAX_AUTOMATION_NAME_LENGTH = 120

/** Maximum character length for an automation instruction prompt. */
export const MAX_AUTOMATION_PROMPT_LENGTH = 4_000

/** Shared Zod schema validating outbound notification channel targets. */
export const NotifyTargetSchema = z
  .object({
    platform: z.string().trim().min(1),
    botId: z.string().trim().min(1),
    channelId: z.string().trim().min(1),
    isDirect: z.boolean(),
  })
  .strict()

const SUBAGENT_METADATA_KEYS: readonly string[] = Object.freeze([
  'subagentId',
  'subagentRunId',
  'parentSessionId',
])

const ASSISTANT_MESSAGE_EVENT_TYPE = 'assistant.message' as const
const TURN_COMPLETED_EVENT_TYPE = 'turn.completed' as const
const JSON_INDENT_SPACES = 2
const MAX_SUMMARY_CHARS = 500
const TRUNCATION_SUFFIX = '…'

/** Dispose a list of disposables in reverse registration order and clear the array. */
export function disposeAll(disposers: Disposable[]): void {
  for (const dispose of disposers.splice(0).reverse()) {
    dispose()
  }
}

/**
 * Soft-probe an optional Cordis service on `ctx` and automatically re-bind or release
 * whenever `internal/service` notifies changes for `serviceKey`.
 */
export function bindOptionalService<TService>(
  ctx: Context,
  serviceKey: string,
  onBind: (service: TService) => Disposable | undefined,
): Disposable {
  let activeService: TService | undefined
  let releaseCurrent: Disposable | undefined

  const syncBinding = (): void => {
    const probed = ctx.get(serviceKey, true) as TService | undefined
    if (probed === activeService) return
    releaseCurrent?.()
    releaseCurrent = undefined
    activeService = probed
    if (probed !== undefined && probed !== null) {
      releaseCurrent = onBind(probed)
    }
  }

  syncBinding()
  const offService = ctx.on(INTERNAL_SERVICE_EVENT, (...args: unknown[]) => {
    if (args[0] === serviceKey) {
      syncBinding()
    }
  })

  return () => {
    offService()
    releaseCurrent?.()
    releaseCurrent = undefined
    activeService = undefined
  }
}

/** Erase the specific input type parameter on a typed {@link ToolEntry} for heterogeneous arrays. */
export function eraseToolEntry<TInput>(entry: ToolEntry<TInput>): ToolEntry {
  return entry as unknown as ToolEntry
}

/** Build a successful plain-text {@link ToolExecutionResult}. */
export function createTextResult(
  text: string,
  metadata?: Readonly<Record<string, unknown>>,
): ToolExecutionResult {
  return {
    ok: true,
    content: [{ type: ContentBlockType.TEXT, text }],
    ...(metadata !== undefined ? { metadata } : {}),
  }
}

/** Build a successful JSON-serialized {@link ToolExecutionResult}. */
export function createJsonResult(
  payload: unknown,
  metadata?: Readonly<Record<string, unknown>>,
): ToolExecutionResult {
  return createTextResult(JSON.stringify(payload, null, JSON_INDENT_SPACES), metadata)
}

/** Build a failed {@link ToolExecutionResult} with a machine-readable error code. */
export function createErrorResult(
  errorCode: string,
  message: string,
  isRetryable = false,
): ToolExecutionResult {
  return {
    ok: false,
    errorCode,
    isRetryable,
    content: [{ type: ContentBlockType.TEXT, text: message }],
  }
}

/** Convert an unknown caught error into a failed {@link ToolExecutionResult}. */
export function formatErrorAsToolResult(
  error: unknown,
  fallbackCode?: string,
): ToolExecutionResult {
  const message = error instanceof Error ? error.message : String(error)
  return createErrorResult(fallbackCode ?? ToolErrorCode.EXECUTION_FAILED, message, false)
}

/** Truncate summary text cleanly to `maxChars`. */
export function truncateSummary(text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`
}

function isTextContentBlock(
  block: unknown,
): block is { readonly type: string; readonly text: string } {
  return (
    block !== null &&
    typeof block === 'object' &&
    (block as { readonly type?: unknown }).type === ContentBlockType.TEXT &&
    typeof (block as { readonly text?: unknown }).text === 'string'
  )
}

/** Extract concatenated text blocks from an event payload if present. */
export function extractTextFromContentBlocks(rawContent: unknown): string {
  if (!Array.isArray(rawContent)) return ''
  const parts: string[] = []
  for (const block of rawContent) {
    if (isTextContentBlock(block)) {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

function extractEventReplyText(event: AgentEventRecord): string {
  if (event.type === ASSISTANT_MESSAGE_EVENT_TYPE) {
    const contentText = extractTextFromContentBlocks(event.payload.content)
    if (contentText.length > 0) return contentText
    if (typeof event.payload.text === 'string') {
      return event.payload.text.trim()
    }
    return ''
  }
  if (event.type === TURN_COMPLETED_EVENT_TYPE && typeof event.payload.finalText === 'string') {
    return event.payload.finalText.trim()
  }
  return ''
}

/** Extract the final assistant reply text for `turnId` from `agent_events`. */
export function extractTurnReplyText(events: readonly AgentEventRecord[], turnId: string): string {
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx]
    if (event === undefined || event.turnId !== turnId) continue
    const reply = extractEventReplyText(event)
    if (reply.length > 0) return reply
  }
  return ''
}

/** Return `true` when tool metadata identifies an automation-dispatched turn. */
export function isAutomationTurnMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return metadata?.[AUTOMATION_TURN_FLAG_KEY] === true
}

/** Return `true` when tool metadata belongs to a child subagent execution. */
export function isSubagentTurnMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (metadata === undefined) return false
  for (const key of SUBAGENT_METADATA_KEYS) {
    const value = metadata[key]
    if (typeof value === 'string' && value.trim().length > 0) return true
  }
  return false
}

/** Return `true` when `sessionId` or turn `metadata` indicates a child subagent session. */
export async function isChildSubagentContext(
  agent: AgentServiceApi,
  sessionId: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): Promise<boolean> {
  if (isSubagentTurnMetadata(metadata)) return true
  const session = await agent.getSession(sessionId)
  return session?.parentSessionId !== null && session?.parentSessionId !== undefined
}
