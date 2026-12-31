import { ElysiaError } from '@elysia-ai/kernel'
import { z } from 'zod'
import { ContentBlockType } from '../llm/types.ts'
import { raceWithAbortSignal } from '../tools/pipeline-shared.ts'
import {
  ToolApprovalPolicy,
  ToolCategory,
  type ToolEntry,
  type ToolExecutionResult,
  ToolRiskLevel,
  type ToolRunContext,
} from '../tools/types.ts'
import {
  SUBAGENT_CANCEL_TOOL_NAME,
  SUBAGENT_FORK_TOOL_NAME,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_STATUS_TOOL_NAME,
  SubagentErrorCode,
  type SubagentHandle,
  type SubagentManagerApi,
  SubagentMode,
  type SubagentResult,
  type SubagentRunRecord,
  SubagentRunStatus,
} from './types.ts'

const MIN_NON_EMPTY_LENGTH = 1
const MIN_TOOL_MAX_STEPS = 1
const MAX_TOOL_MAX_STEPS = 50
/** Permission capability required to launch an isolated `subagent.spawn` child run. */
export const SUBAGENT_SPAWN_CAPABILITY = `tool:${SUBAGENT_SPAWN_TOOL_NAME}` as const

/** Permission capability required to launch a forked `subagent.fork` child run. */
export const SUBAGENT_FORK_CAPABILITY = `tool:${SUBAGENT_FORK_TOOL_NAME}` as const

/** Permission capability required to inspect subagent run state via `subagent.status`. */
export const SUBAGENT_STATUS_CAPABILITY = `tool:${SUBAGENT_STATUS_TOOL_NAME}` as const

/** Permission capability required to cancel an active subagent run via `subagent.cancel`. */
export const SUBAGENT_CANCEL_CAPABILITY = `tool:${SUBAGENT_CANCEL_TOOL_NAME}` as const
const SUBAGENT_TOOL_TAGS: readonly string[] = Object.freeze(['subagent', 'delegation'])

/**
 * Zod v4 argument schema shared by `subagent.spawn` and `subagent.fork` tools.
 */
export const SubagentLaunchToolInputSchema = z
  .object({
    prompt: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    profileName: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
    modelId: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
    allowedTools: z.array(z.string().trim().min(MIN_NON_EMPTY_LENGTH)).optional(),
    maxSteps: z.number().int().min(MIN_TOOL_MAX_STEPS).max(MAX_TOOL_MAX_STEPS).optional(),
    systemPrompt: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
    isBackground: z.boolean().default(false),
    backendId: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

/** Validated argument type for `subagent.spawn` and `subagent.fork` tools. */
export type SubagentLaunchToolInput = z.infer<typeof SubagentLaunchToolInputSchema>

/**
 * Zod v4 argument schema for the `subagent.status` tool.
 */
export const SubagentStatusToolInputSchema = z
  .object({
    subagentId: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

/** Validated argument type for the `subagent.status` tool. */
export type SubagentStatusToolInput = z.infer<typeof SubagentStatusToolInputSchema>

/**
 * Zod v4 argument schema for the `subagent.cancel` tool.
 */
export const SubagentCancelToolInputSchema = z
  .object({
    subagentId: z.string().trim().min(MIN_NON_EMPTY_LENGTH),
    reason: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

/** Validated argument type for the `subagent.cancel` tool. */
export type SubagentCancelToolInput = z.infer<typeof SubagentCancelToolInputSchema>

/**
 * Optional hooks accepted by subagent tool definition factories.
 */
export interface CreateSubagentToolsOptions {
  /** Optional callback resolving the calling parent Turn's effective tool allowlist ceiling. */
  readonly resolveParentAllowedTools?: (
    runCtx: ToolRunContext,
  ) => Promise<readonly string[]> | readonly string[]
}

function createSubagentToolError(
  errorCode: string,
  message: string,
  isRetryable = false,
): ToolExecutionResult {
  return Object.freeze({
    ok: false,
    errorCode,
    isRetryable,
    content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text: message })]),
  })
}

function mapUnknownSubagentToolError(error: unknown): ToolExecutionResult {
  if (ElysiaError.is(error)) {
    return createSubagentToolError(error.code, error.message, error.retryable)
  }
  const message = error instanceof Error ? error.message : String(error)
  return createSubagentToolError(SubagentErrorCode.INVALID_INPUT, message)
}

function formatBackgroundLaunchResult(handle: SubagentHandle): ToolExecutionResult {
  const payload = Object.freeze({
    subagentId: handle.subagentId,
    subagentSessionId: handle.subagentSessionId,
    mode: handle.mode,
    depth: handle.depth,
    status: SubagentRunStatus.RUNNING,
    isBackground: true,
    allowedTools: handle.allowedTools,
  })
  return Object.freeze({
    ok: true,
    content: Object.freeze([
      Object.freeze({
        type: ContentBlockType.TEXT,
        text: JSON.stringify(payload),
      }),
    ]),
    metadata: payload,
  })
}

function formatForegroundSubagentResult(result: SubagentResult): ToolExecutionResult {
  const isOk = result.status === SubagentRunStatus.COMPLETED
  return Object.freeze({
    ok: isOk,
    errorCode: isOk ? undefined : (result.errorCode ?? SubagentErrorCode.ACP_UNAVAILABLE),
    isRetryable: false,
    content: Object.freeze([
      Object.freeze({
        type: ContentBlockType.TEXT,
        text: result.summary,
      }),
    ]),
    metadata: Object.freeze({
      subagentId: result.subagentId,
      subagentSessionId: result.subagentSessionId,
      mode: result.mode,
      depth: result.depth,
      status: result.status,
      stepCount: result.stepCount,
    }),
  })
}

function canSessionAccessRun(sessionId: string, run: SubagentRunRecord): boolean {
  return run.parentSessionId === sessionId || run.rootSessionId === sessionId
}

async function executeSubagentLaunchTool(
  manager: SubagentManagerApi,
  mode: SubagentMode,
  input: Readonly<SubagentLaunchToolInput>,
  runCtx: ToolRunContext,
  options: CreateSubagentToolsOptions,
): Promise<ToolExecutionResult> {
  runCtx.signal.throwIfAborted()
  try {
    const parentAllowedTools = options.resolveParentAllowedTools
      ? await options.resolveParentAllowedTools(runCtx)
      : undefined
    const handle = await manager.launch({
      mode,
      parentSessionId: runCtx.sessionId,
      parentTurnId: runCtx.turnId,
      principal: runCtx.principal,
      prompt: input.prompt,
      profileName: input.profileName,
      modelId: input.modelId,
      allowedTools: input.allowedTools,
      parentAllowedTools,
      maxSteps: input.maxSteps,
      systemPrompt: input.systemPrompt,
      isBackground: input.isBackground,
      backendId: input.backendId,
      signal: input.isBackground ? undefined : runCtx.signal,
    })

    if (handle.isBackground) {
      return formatBackgroundLaunchResult(handle)
    }
    const result = await raceWithAbortSignal(handle.done, runCtx.signal)
    return formatForegroundSubagentResult(result)
  } catch (error: unknown) {
    runCtx.signal.throwIfAborted()
    return mapUnknownSubagentToolError(error)
  }
}

function createSubagentLaunchTool(
  manager: SubagentManagerApi,
  mode: SubagentMode,
  options: CreateSubagentToolsOptions,
): ToolEntry<SubagentLaunchToolInput, SubagentLaunchToolInput> {
  const isFork = mode === SubagentMode.FORK
  return {
    name: isFork ? SUBAGENT_FORK_TOOL_NAME : SUBAGENT_SPAWN_TOOL_NAME,
    description: isFork
      ? 'Fork a subagent from the parent session completed-turn history prefix with a strictly narrowed tool allowlist.'
      : 'Spawn an isolated subagent with a blank conversation context and a strictly narrowed tool allowlist.',
    inputSchema: SubagentLaunchToolInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: Object.freeze([
      isFork ? SUBAGENT_FORK_CAPABILITY : SUBAGENT_SPAWN_CAPABILITY,
    ]),
    needsApproval: ToolApprovalPolicy.AUTO,
    deferred: false,
    category: ToolCategory.SUBAGENT,
    tags: SUBAGENT_TOOL_TAGS,
    execute(resolvedInput, runCtx): Promise<ToolExecutionResult> {
      return executeSubagentLaunchTool(manager, mode, resolvedInput, runCtx, options)
    },
  }
}

/**
 * Create the `subagent.spawn` {@link ToolEntry} launching a fresh blank-context child subagent.
 *
 * @param manager - Authoritative {@link SubagentManagerApi} orchestrator.
 * @param options - Optional parent tool allowlist resolver.
 * @returns Ready-to-register {@link ToolEntry} named `subagent.spawn`.
 */
export function createSubagentSpawnTool(
  manager: SubagentManagerApi,
  options: CreateSubagentToolsOptions = {},
): ToolEntry<SubagentLaunchToolInput, SubagentLaunchToolInput> {
  return createSubagentLaunchTool(manager, SubagentMode.SPAWN, options)
}

/**
 * Create the `subagent.fork` {@link ToolEntry} launching a child subagent seeded from the
 * parent session's completed-turn prefix (never copying dangling `tool.call` events).
 *
 * @param manager - Authoritative {@link SubagentManagerApi} orchestrator.
 * @param options - Optional parent tool allowlist resolver.
 * @returns Ready-to-register {@link ToolEntry} named `subagent.fork`.
 */
export function createSubagentForkTool(
  manager: SubagentManagerApi,
  options: CreateSubagentToolsOptions = {},
): ToolEntry<SubagentLaunchToolInput, SubagentLaunchToolInput> {
  return createSubagentLaunchTool(manager, SubagentMode.FORK, options)
}

/**
 * Create the read-only `subagent.status` {@link ToolEntry} inspecting subagents owned by
 * the current parent session.
 *
 * @param manager - Authoritative {@link SubagentManagerApi} orchestrator.
 * @returns Ready-to-register {@link ToolEntry} named `subagent.status`.
 */
export function createSubagentStatusTool(
  manager: SubagentManagerApi,
): ToolEntry<SubagentStatusToolInput, SubagentStatusToolInput> {
  return {
    name: SUBAGENT_STATUS_TOOL_NAME,
    description:
      'Inspect the status and result summary of subagents spawned by the current session.',
    inputSchema: SubagentStatusToolInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([SUBAGENT_STATUS_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: false,
    category: ToolCategory.SUBAGENT,
    tags: SUBAGENT_TOOL_TAGS,
    async execute(resolvedInput, runCtx): Promise<ToolExecutionResult> {
      runCtx.signal.throwIfAborted()
      if (resolvedInput.subagentId !== undefined) {
        const run = manager.getRun(resolvedInput.subagentId)
        if (!run || !canSessionAccessRun(runCtx.sessionId, run)) {
          return createSubagentToolError(
            SubagentErrorCode.RUN_NOT_FOUND,
            `Subagent "${resolvedInput.subagentId}" was not found for this session`,
          )
        }
        return Object.freeze({
          ok: true,
          content: Object.freeze([
            Object.freeze({ type: ContentBlockType.TEXT, text: JSON.stringify(run) }),
          ]),
          metadata: Object.freeze({ subagentId: run.subagentId, status: run.status }),
        })
      }

      const runs = manager.listRuns(runCtx.sessionId)
      return Object.freeze({
        ok: true,
        content: Object.freeze([
          Object.freeze({ type: ContentBlockType.TEXT, text: JSON.stringify({ runs }) }),
        ]),
        metadata: Object.freeze({ count: runs.length }),
      })
    },
  }
}

/**
 * Create the `subagent.cancel` {@link ToolEntry} cancelling an active subagent owned by
 * the current parent session.
 *
 * @param manager - Authoritative {@link SubagentManagerApi} orchestrator.
 * @returns Ready-to-register {@link ToolEntry} named `subagent.cancel`.
 */
export function createSubagentCancelTool(
  manager: SubagentManagerApi,
): ToolEntry<SubagentCancelToolInput, SubagentCancelToolInput> {
  return {
    name: SUBAGENT_CANCEL_TOOL_NAME,
    description: 'Cancel an active subagent launched by the current session.',
    inputSchema: SubagentCancelToolInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([SUBAGENT_CANCEL_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: false,
    category: ToolCategory.SUBAGENT,
    tags: SUBAGENT_TOOL_TAGS,
    async execute(resolvedInput, runCtx): Promise<ToolExecutionResult> {
      runCtx.signal.throwIfAborted()
      const run = manager.getRun(resolvedInput.subagentId)
      if (!run || !canSessionAccessRun(runCtx.sessionId, run)) {
        return createSubagentToolError(
          SubagentErrorCode.RUN_NOT_FOUND,
          `Subagent "${resolvedInput.subagentId}" was not found for this session`,
        )
      }

      const isCancelled = await manager.cancel(resolvedInput.subagentId, resolvedInput.reason)
      const payload = Object.freeze({
        subagentId: resolvedInput.subagentId,
        isCancelled,
        status: manager.getRun(resolvedInput.subagentId)?.status ?? run.status,
      })
      return Object.freeze({
        ok: true,
        content: Object.freeze([
          Object.freeze({ type: ContentBlockType.TEXT, text: JSON.stringify(payload) }),
        ]),
        metadata: payload,
      })
    },
  }
}

/**
 * Create the complete suite of four built-in subagent orchestration tools
 * (`subagent.spawn`, `subagent.fork`, `subagent.status`, `subagent.cancel`).
 *
 * @param manager - Authoritative {@link SubagentManagerApi} orchestrator.
 * @param options - Optional parent tool allowlist resolver.
 * @returns Frozen ordered list of all four {@link ToolEntry} definitions.
 */
export function createSubagentTools(
  manager: SubagentManagerApi,
  options: CreateSubagentToolsOptions = {},
): readonly ToolEntry[] {
  return Object.freeze([
    createSubagentSpawnTool(manager, options) as unknown as ToolEntry,
    createSubagentForkTool(manager, options) as unknown as ToolEntry,
    createSubagentStatusTool(manager) as unknown as ToolEntry,
    createSubagentCancelTool(manager) as unknown as ToolEntry,
  ])
}
