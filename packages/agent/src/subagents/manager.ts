import { AgentSessionStatus, EventSurface } from '@elysia-ai/database'
import { type Context, type Disposable, ElysiaError } from '@elysia-ai/kernel'
import type { TokenMeter } from '../llm/token-meter.ts'
import { ContentBlockType, EMPTY_TOKEN_USAGE_BUCKETS, type LlmServiceApi } from '../llm/types.ts'
import type { DurableInbox } from '../loop/inbox.ts'
import {
  AgentEventName,
  type AgentLoopConfig,
  type AgentTurnEndEvent,
  type ApprovalRequestEvent,
  type ApprovalResolvedEvent,
  InboxMode,
  TurnPhase,
} from '../loop/types.ts'
import type { CompactionEngine } from '../memory/compaction.ts'
import type { PromptComposer } from '../prompt/composer.ts'
import type { SkillRegistry } from '../prompt/skills.ts'
import { deriveMessages } from '../session/projection.ts'
import { type EventAppender, generateUuidV7 } from '../session/store.ts'
import { AgentEventType, type AgentSessionRecord, type PrincipalRef } from '../session/types.ts'
import type { ApprovalBroker } from '../tools/approvals.ts'
import type { SkillGateValidator, ToolOutputSpillHandler } from '../tools/pipeline.ts'
import {
  formatErrorMessage,
  normalizeOptionalTrimmedString,
  waitWithGraceTimeout,
} from '../tools/pipeline-shared.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { SandboxBackend, SandboxPolicy } from '../tools/sandbox/types.ts'
import type { SandboxMode, ToolEntry } from '../tools/types.ts'
import { createInProcessAgentBackend } from './backend.ts'
import { extractCompletedTurnPrefix, seedForkedSessionEvents } from './fork-prefix.ts'
import { SubagentProfileRegistry, type SubagentProfileRootDescriptor } from './profiles.ts'
import { type CreateSubagentToolsOptions, createSubagentTools } from './tools.ts'
import {
  type AgentBackendExecution,
  type AgentExecutionBackend,
  type AgentExecutionRequest,
  createSubagentCancelError,
  createSubagentError,
  extractSubagentAbortReason,
  isRecursiveSubagentTool,
  type LaunchSubagentInput,
  SubagentErrorCode,
  type SubagentForkInput,
  type SubagentHandle,
  type SubagentLaunchCommonInput,
  type SubagentLogger,
  type SubagentManagerApi,
  type SubagentMirroredApprovalRequest,
  type SubagentMirroredApprovalResolved,
  SubagentMode,
  type SubagentProfile,
  type SubagentProfileReloadSummary,
  type SubagentResult,
  type SubagentRunRecord,
  SubagentRunStatus,
  type SubagentSpawnInput,
  type SubagentsConfig,
  SubagentsConfigSchema,
} from './types.ts'

const SUBAGENT_LOGGER_SCOPE = 'agent:subagents'
const SUBAGENT_CONVERSATION_KEY_PREFIX = 'subagent:'
const SUBAGENT_INBOX_ID_PREFIX = 'subagent_result:'
const SUBAGENT_INBOX_SOURCE_PREFIX = 'subagent:'
const DEFAULT_CANCEL_REASON = 'subagent_cancelled'
const DEFAULT_SHUTDOWN_REASON = 'service_shutdown'
const DEFAULT_PARENT_ABORT_REASON = 'parent_turn_aborted'
const MAX_LINEAGE_WALK_HOPS = 16
const MAX_SUMMARY_PREVIEW_CHARS = 2_000
const SUMMARY_TRUNCATION_SUFFIX = '...[truncated]'
const MIN_MAX_STEPS = 1
const MAX_MAX_STEPS = 50

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const INBOX_ENQUEUED_EVENT_TYPES: readonly AgentEventType[] = Object.freeze([
  AgentEventType.INBOX_ENQUEUED,
])

/**
 * Input parameters accepted by {@link narrowSubagentAllowedTools}.
 */
export interface NarrowSubagentToolsInput {
  /** Authoritative tools permitted in the parent execution context. */
  readonly parentAllowedTools: readonly string[]
  /** Optional profile allowlist intersected monotonically against `parentAllowedTools`. */
  readonly profileAllowedTools?: readonly string[]
  /** Optional explicit per-launch allowlist (must be a subset of parent/profile ceiling). */
  readonly requestedAllowedTools?: readonly string[]
}

/**
 * Construction options accepted by {@link SubagentManager} and {@link createSubagentManager}.
 */
export interface SubagentManagerOptions {
  /** Owning Cordis context hosting `agent/*` lifecycle and approval events. */
  readonly ctx: Context
  /** Model-neutral LLM streaming service (`ctx.llm`) backing the default in-process backend. */
  readonly llm: LlmServiceApi
  /** Append-only event store persisting child `agent_sessions` and `agent_events`. */
  readonly appender: EventAppender
  /** Durable Inbox delivering background subagent summaries back to parent sessions. */
  readonly inbox: DurableInbox
  /** Authoritative parent {@link ToolRegistry} used to resolve and narrow child tools. */
  readonly toolRegistry: ToolRegistry
  /** Optional shared {@link ApprovalBroker} enabling mirrored G3 human approvals. */
  readonly approvalBroker?: ApprovalBroker
  /** Optional shared {@link PromptComposer} for in-process child turns. */
  readonly promptComposer?: PromptComposer
  /** Optional partial configuration overrides validated through {@link SubagentsConfigSchema}. */
  readonly config?: Partial<SubagentsConfig>
  /** Optional explicit profile scan roots overriding `config.profileRoots`. */
  readonly profileRoots?: readonly (string | SubagentProfileRootDescriptor)[]
  /** Optional pre-built {@link SubagentProfileRegistry} instance. */
  readonly profileRegistry?: SubagentProfileRegistry
  /** Optional custom default backend replacing {@link InProcessAgentBackend}. */
  readonly defaultBackend?: AgentExecutionBackend
  /** Optional extra backends registered immediately (e.g. out-of-process ACP backends). */
  readonly backends?: readonly AgentExecutionBackend[]
  /** Optional base {@link AgentLoopConfig} overrides forwarded to {@link InProcessAgentBackend}. */
  readonly loopConfig?: Partial<AgentLoopConfig>
  /** Optional sandbox mode forwarded to child tool pipelines. */
  readonly sandboxMode?: SandboxMode
  /** Optional declarative OS sandbox policy forwarded to the default in-process child pipeline. */
  readonly sandboxPolicy?: SandboxPolicy
  /** Optional OS sandbox backend forwarded to the default in-process child pipeline. */
  readonly sandboxBackend?: SandboxBackend
  /** Optional workspace root forwarded to profile scanning and child tool pipelines. */
  readonly workspaceRoot?: string
  /** Whether `needsApproval: 'auto'` low/medium non-destructive tools auto-approve. */
  readonly isAutoApproveLowRiskReadOnly?: boolean
  /** Optional G1 428 skill-gate validator forwarded to the default in-process child pipeline. */
  readonly checkSkillGate?: SkillGateValidator
  /** Optional `SKILL.md` registry forwarded to the default in-process child turns. */
  readonly skillRegistry?: SkillRegistry
  /** Optional G4 output spill handler forwarded to the default in-process child pipeline. */
  readonly spillToolOutput?: ToolOutputSpillHandler
  /** Optional three-tier compaction engine (L1/L2/L3) forwarded to default in-process child turns. */
  readonly compaction?: CompactionEngine
  /** Optional per-session API usage token meter forwarded to default in-process child turns. */
  readonly tokenMeter?: TokenMeter
  /** Optional fallback context window ceiling forwarded to child turns. */
  readonly defaultContextWindow?: number
  /**
   * Optional callback resolving the parent session's authoritative allowed tools ceiling
   * (monotonically intersected with any per-launch `parentAllowedTools`).
   */
  readonly resolveParentAllowedTools?: (
    parentSessionId: string,
    principal: PrincipalRef,
  ) => Promise<readonly string[]> | readonly string[]
  /**
   * Optional callback resolving the parent session's active `workingDirectory` when a launch
   * input omits an explicit override.
   */
  readonly resolveParentWorkingDirectory?: (parentSessionId: string) => string | undefined
  /** Optional synchronous hook invoked whenever a subagent approval is mirrored to its parent. */
  readonly onApprovalMirrored?: (event: SubagentMirroredApprovalRequest) => void
  /** Optional synchronous hook invoked whenever a mirrored subagent approval resolves. */
  readonly onApprovalResolvedMirrored?: (event: SubagentMirroredApprovalResolved) => void
  /** Optional callback waking the parent session drain after a background result is enqueued. */
  readonly onParentInboxEnqueued?: (parentSessionId: string) => void
  /** Optional structured logger overriding `ctx.logger('agent:subagents')`. */
  readonly logger?: SubagentLogger
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

/**
 * Options accepted by {@link SubagentManager.abortAllAndDrain}.
 */
export interface AbortAllSubagentsOptions {
  /** Diagnostic cancellation reason attached to aborted subagents. */
  readonly reason?: string
  /** Maximum milliseconds to wait for active runs and mirror tasks to settle. */
  readonly graceMs?: number
}

interface SessionLineage {
  readonly session: AgentSessionRecord
  readonly depth: number
  readonly rootSessionId: string
}

interface ResolvedLaunchPlan {
  readonly subagentId: string
  readonly mode: SubagentMode
  readonly backend: AgentExecutionBackend
  readonly profile: SubagentProfile | undefined
  readonly lineage: SessionLineage
  readonly childDepth: number
  readonly modelId: string
  readonly maxSteps: number
  readonly systemPrompt: string | undefined
  readonly allowedTools: readonly string[]
  readonly isBackground: boolean
  readonly workingDirectory: string | undefined
}

interface TrackedSubagentRun {
  readonly subagentId: string
  readonly subagentSessionId: string
  readonly parentSessionId: string
  readonly parentTurnId: string
  readonly rootSessionId: string
  readonly mode: SubagentMode
  readonly backendId: string
  readonly profileName: string | undefined
  readonly modelId: string
  readonly depth: number
  readonly isBackground: boolean
  readonly allowedTools: readonly string[]
  readonly maxSteps: number
  readonly principal: PrincipalRef
  readonly startedAt: number
  readonly runAbortController: AbortController
  status: SubagentRunStatus
  completedAt: number | null
  result: SubagentResult | null
  execution: AgentBackendExecution | null
  done: Promise<SubagentResult>
}

function clampSummaryText(rawText: string): string {
  const trimmed = rawText.trim()
  if (trimmed.length <= MAX_SUMMARY_PREVIEW_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_SUMMARY_PREVIEW_CHARS)}${SUMMARY_TRUNCATION_SUFFIX}`
}

function formatSubagentInboxSummary(result: SubagentResult, profileName?: string): string {
  const profilePart = profileName ? ` profile=${profileName}` : ''
  const header = `[Subagent Result: id=${result.subagentId} mode=${result.mode}${profilePart} status=${result.status} steps=${String(result.stepCount)}]`
  const detail = result.errorCode
    ? `${result.errorCode}: ${clampSummaryText(result.errorMessage ?? result.summary)}`
    : clampSummaryText(result.summary)
  return `${header}\n${detail}`
}

function toSubagentRunRecord(run: TrackedSubagentRun): SubagentRunRecord {
  return Object.freeze({
    subagentId: run.subagentId,
    subagentSessionId: run.subagentSessionId,
    parentSessionId: run.parentSessionId,
    parentTurnId: run.parentTurnId,
    rootSessionId: run.rootSessionId,
    mode: run.mode,
    backendId: run.backendId,
    profileName: run.profileName,
    modelId: run.modelId,
    depth: run.depth,
    status: run.status,
    isBackground: run.isBackground,
    allowedTools: run.allowedTools,
    maxSteps: run.maxSteps,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    result: run.result,
  })
}

function collectRunRecords(
  runs: ReadonlyMap<string, TrackedSubagentRun>,
  parentSessionId?: string,
): readonly SubagentRunRecord[] {
  const records: SubagentRunRecord[] = []
  for (const run of runs.values()) {
    if (parentSessionId !== undefined && run.parentSessionId !== parentSessionId) continue
    records.push(toSubagentRunRecord(run))
  }
  return Object.freeze(records)
}

function intersectOrderedToolLists(
  baseTools: readonly string[],
  constraintTools: readonly string[],
): readonly string[] {
  const allowedSet = new Set(
    constraintTools.map((name) => name.trim()).filter((name) => name.length > 0),
  )
  const intersected: string[] = []
  const seen = new Set<string>()
  for (const rawName of baseTools) {
    const toolName = rawName.trim()
    if (toolName.length === 0 || !allowedSet.has(toolName) || seen.has(toolName)) continue
    seen.add(toolName)
    intersected.push(toolName)
  }
  return Object.freeze(intersected)
}

function assertAllowedRequestedTool(rawName: string, ceilingSet: ReadonlySet<string>): string {
  const toolName = rawName.trim()
  if (toolName.length === 0) {
    throw createSubagentError(
      SubagentErrorCode.INVALID_INPUT,
      'Subagent allowedTools entries must be non-empty strings',
      HTTP_STATUS_BAD_REQUEST,
    )
  }
  if (isRecursiveSubagentTool(toolName)) {
    throw createSubagentError(
      SubagentErrorCode.RECURSIVE_TOOL_FORBIDDEN,
      `Recursive subagent tool "${toolName}" cannot be granted to a child subagent`,
      HTTP_STATUS_FORBIDDEN,
      false,
      { toolName },
    )
  }
  if (!ceilingSet.has(toolName)) {
    throw createSubagentError(
      SubagentErrorCode.TOOL_ESCALATION_DENIED,
      `Tool "${toolName}" is not permitted within the parent/profile allowlist ceiling`,
      HTTP_STATUS_FORBIDDEN,
      false,
      { toolName },
    )
  }
  return toolName
}

/**
 * Compute a strictly monotonically narrowed child tool allowlist (`effective ⊆ parentAllowedTools`)
 * that never leaks recursive `subagent.*` tools and rejects explicit privilege escalation.
 *
 * - Profile `allowedTools` are intersected with the parent's permitted tools (so a reusable
 *   profile never grants tools the parent itself cannot access).
 * - Explicit per-call `requestedAllowedTools` reject recursive `subagent.*` tools with
 *   `AGENT_SUBAGENT_RECURSIVE_TOOL_FORBIDDEN` (403) and reject any tool outside the parent or
 *   profile ceiling with `AGENT_SUBAGENT_TOOL_ESCALATION_DENIED` (403).
 *
 * @param input - Parent allowlist, optional profile allowlist, and optional explicit request list.
 * @returns Frozen deduplicated effective tool allowlist for the child subagent.
 */
export function narrowSubagentAllowedTools(input: NarrowSubagentToolsInput): readonly string[] {
  const parentSet = new Set(
    input.parentAllowedTools
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !isRecursiveSubagentTool(name)),
  )
  const ceilingSet =
    input.profileAllowedTools !== undefined
      ? new Set(
          input.profileAllowedTools
            .map((name) => name.trim())
            .filter((name) => !isRecursiveSubagentTool(name) && parentSet.has(name)),
        )
      : parentSet

  if (input.requestedAllowedTools === undefined) {
    return Object.freeze([...ceilingSet])
  }

  const narrowed: string[] = []
  const seen = new Set<string>()
  for (const rawName of input.requestedAllowedTools) {
    const toolName = assertAllowedRequestedTool(rawName, ceilingSet)
    if (!seen.has(toolName)) {
      seen.add(toolName)
      narrowed.push(toolName)
    }
  }
  return Object.freeze(narrowed)
}

function validateMaxStepsOverride(
  explicitMaxSteps: number | undefined,
  fallbackMaxSteps: number,
): number {
  const effective = explicitMaxSteps ?? fallbackMaxSteps
  if (!Number.isInteger(effective) || effective < MIN_MAX_STEPS || effective > MAX_MAX_STEPS) {
    throw createSubagentError(
      SubagentErrorCode.INVALID_INPUT,
      `Subagent maxSteps must be an integer between ${String(MIN_MAX_STEPS)} and ${String(MAX_MAX_STEPS)}`,
      HTTP_STATUS_BAD_REQUEST,
      false,
      { maxSteps: effective },
    )
  }
  return effective
}

function combineSystemPrompts(
  profilePrompt: string | undefined,
  overridePrompt: string | undefined,
): string | undefined {
  const left = profilePrompt?.trim() ?? ''
  const right = overridePrompt?.trim() ?? ''
  if (left.length > 0 && right.length > 0) return `${left}\n\n${right}`
  if (right.length > 0) return right
  return left.length > 0 ? left : undefined
}

async function resolveSessionLineage(
  appender: EventAppender,
  sessionId: string,
): Promise<SessionLineage> {
  const session = await appender.getSession(sessionId)
  if (!session) {
    throw createSubagentError(
      SubagentErrorCode.PARENT_SESSION_NOT_FOUND,
      `Parent session "${sessionId}" does not exist`,
      HTTP_STATUS_NOT_FOUND,
      false,
      { parentSessionId: sessionId },
    )
  }

  let depth = 0
  let cursor = session
  const visited = new Set<string>([session.id])
  while (cursor.parentSessionId !== null && depth < MAX_LINEAGE_WALK_HOPS) {
    depth += 1
    if (visited.has(cursor.parentSessionId)) break
    visited.add(cursor.parentSessionId)
    const ancestor = await appender.getSession(cursor.parentSessionId)
    if (!ancestor) break
    cursor = ancestor
  }

  return Object.freeze({ session, depth, rootSessionId: cursor.id })
}

function buildSubagentInboxMetadata(
  tracked: TrackedSubagentRun,
  result: SubagentResult,
): Readonly<Record<string, unknown>> {
  const metadata: Record<string, unknown> = {
    source: `${SUBAGENT_INBOX_SOURCE_PREFIX}${result.subagentId}`,
    subagentId: result.subagentId,
    subagentSessionId: result.subagentSessionId,
    parentSessionId: result.parentSessionId,
    rootSessionId: result.rootSessionId,
    mode: result.mode,
    status: result.status,
    stepCount: result.stepCount,
    completedAt: result.completedAt,
  }
  if (tracked.profileName !== undefined) metadata.profileName = tracked.profileName
  if (result.errorCode !== undefined) metadata.errorCode = result.errorCode
  if (result.errorMessage !== undefined) metadata.errorMessage = result.errorMessage
  return Object.freeze(metadata)
}

function buildMirroredApprovalFields(tracked: TrackedSubagentRun) {
  return {
    sessionId: tracked.parentSessionId,
    parentSessionId: tracked.parentSessionId,
    rootSessionId: tracked.rootSessionId,
    subagentId: tracked.subagentId,
    subagentSessionId: tracked.subagentSessionId,
    parentTurnId: tracked.parentTurnId,
    depth: tracked.depth,
    isMirroredFromSubagent: true as const,
  }
}

function buildMirroredApprovalRequest(
  event: ApprovalRequestEvent,
  tracked: TrackedSubagentRun,
): SubagentMirroredApprovalRequest {
  return Object.freeze({ ...event, ...buildMirroredApprovalFields(tracked) })
}

function buildMirroredApprovalResolved(
  event: ApprovalResolvedEvent,
  tracked: TrackedSubagentRun,
): SubagentMirroredApprovalResolved {
  return Object.freeze({ ...event, ...buildMirroredApprovalFields(tracked) })
}

/**
 * Orchestrates isolated `spawn` / `fork` subagents with hard concurrency (`maxConcurrentSubagents`)
 * and recursion-depth (`maxSubagentDepth`) guardrails, strict monotonic tool allowlist narrowing,
 * parent `AbortSignal` cascade cancellation, cross-session approval mirroring, background
 * {@link DurableInbox} result reflow, and pluggable out-of-process ACP backends.
 */
export class SubagentManager implements SubagentManagerApi {
  readonly #ctx: Context
  readonly #appender: EventAppender
  readonly #inbox: DurableInbox
  readonly #toolRegistry: ToolRegistry
  readonly #config: SubagentsConfig
  readonly #logger: SubagentLogger
  readonly #now: () => number
  readonly #resolveParentAllowedTools: SubagentManagerOptions['resolveParentAllowedTools']
  readonly #resolveParentWorkingDirectory: SubagentManagerOptions['resolveParentWorkingDirectory']
  readonly #onParentInboxEnqueued: SubagentManagerOptions['onParentInboxEnqueued']
  readonly #defaultBackendId: string

  readonly #backends = new Map<string, AgentExecutionBackend>()
  readonly #runsById = new Map<string, TrackedSubagentRun>()
  readonly #runsBySessionId = new Map<string, TrackedSubagentRun>()
  readonly #activeRunsById = new Map<string, TrackedSubagentRun>()
  readonly #deliveredInboxSubagentIds = new Set<string>()
  readonly #mirroredRequestApprovalIds = new Set<string>()
  readonly #mirroredResolvedApprovalIds = new Set<string>()
  readonly #approvalMirrorListeners = new Set<(event: SubagentMirroredApprovalRequest) => void>()
  readonly #approvalResolvedMirrorListeners = new Set<
    (event: SubagentMirroredApprovalResolved) => void
  >()
  readonly #pendingBackgroundTasks = new Set<Promise<void>>()
  readonly #disposers: Disposable[] = []
  readonly #shutdownController = new AbortController()

  readonly #profileRegistry: SubagentProfileRegistry
  #hasLoadedDiskProfiles: boolean
  #reloadProfilesPromise: Promise<SubagentProfileReloadSummary> | null = null
  #inFlightSlotCount = 0
  #isAcceptingLaunches = true
  #isDisposed = false

  /**
   * Construct a {@link SubagentManager} bound to the owning Agent runtime subsystems.
   *
   * @param options - Core runtime dependencies, guardrails config, backends, and mirror hooks.
   */
  constructor(options: SubagentManagerOptions) {
    this.#ctx = options.ctx
    this.#appender = options.appender
    this.#inbox = options.inbox
    this.#toolRegistry = options.toolRegistry
    this.#config = SubagentsConfigSchema.parse(options.config ?? {})
    this.#logger = options.logger ?? options.ctx.logger(SUBAGENT_LOGGER_SCOPE)
    this.#now = options.now ?? Date.now
    this.#resolveParentAllowedTools = options.resolveParentAllowedTools
    this.#resolveParentWorkingDirectory = options.resolveParentWorkingDirectory
    this.#onParentInboxEnqueued = options.onParentInboxEnqueued
    this.#hasLoadedDiskProfiles = options.profileRegistry !== undefined
    this.#profileRegistry =
      options.profileRegistry ??
      new SubagentProfileRegistry({
        workspaceRoot: options.workspaceRoot,
        roots: options.profileRoots ?? this.#config.profileRoots,
        logger: this.#logger,
      })

    if (options.onApprovalMirrored) {
      this.#approvalMirrorListeners.add(options.onApprovalMirrored)
    }
    if (options.onApprovalResolvedMirrored) {
      this.#approvalResolvedMirrorListeners.add(options.onApprovalResolvedMirrored)
    }

    const defaultBackend = this.#resolveDefaultBackend(options)
    this.#defaultBackendId = defaultBackend.id
    this.#backends.set(defaultBackend.id, defaultBackend)
    for (const extraBackend of options.backends ?? []) {
      this.registerBackend(extraBackend)
    }

    this.#attachEventMirrors()
  }

  /** Effective parsed {@link SubagentsConfig} governing this manager. */
  get config(): SubagentsConfig {
    return this.#config
  }

  /** Number of currently active/reserved subagent concurrency slots. */
  get activeCount(): number {
    return this.#inFlightSlotCount
  }

  /**
   * Build the four built-in subagent orchestration {@link ToolEntry} definitions bound to this manager.
   *
   * @param options - Optional parent tool allowlist resolver.
   * @returns Frozen list containing `subagent.spawn`, `subagent.fork`, `subagent.status`, and `subagent.cancel`.
   */
  createTools(options?: CreateSubagentToolsOptions): readonly ToolEntry[] {
    return createSubagentTools(this, options)
  }

  /**
   * Rescan configured Markdown profile roots from disk and refresh the profile index.
   *
   * @returns Loaded and skipped profile counts.
   */
  async reloadProfiles(): Promise<SubagentProfileReloadSummary> {
    const task = this.#profileRegistry.reload().finally(() => {
      if (this.#reloadProfilesPromise === task) {
        this.#reloadProfilesPromise = null
      }
      this.#hasLoadedDiskProfiles = true
    })
    this.#reloadProfilesPromise = task
    return task
  }

  /**
   * Register an inline {@link SubagentProfile} programmatically.
   *
   * @param profile - Subagent profile specification to validate and register.
   * @returns Idempotent {@link Disposable} unregistering the profile.
   */
  registerProfile(profile: SubagentProfile): Disposable {
    return this.#profileRegistry.registerProfile(profile)
  }

  /**
   * Look up a loaded or programmatically registered profile by exact `name`.
   *
   * @param name - Exact profile identifier.
   * @returns Frozen {@link SubagentProfile}, or `undefined` if not loaded.
   */
  getProfile(name: string): SubagentProfile | undefined {
    return this.#profileRegistry.getProfile(name)
  }

  /**
   * Return all currently loaded subagent profiles.
   *
   * @returns Frozen list of {@link SubagentProfile} records.
   */
  listProfiles(): readonly SubagentProfile[] {
    return this.#profileRegistry.listProfiles()
  }

  /**
   * Register a pluggable {@link AgentExecutionBackend} (for example an out-of-process ACP adapter).
   *
   * Rejects duplicate backend IDs rather than silently overwriting existing backends.
   *
   * @param backend - Execution backend implementation.
   * @returns Idempotent {@link Disposable} unregistering `backend`.
   */
  registerBackend(backend: AgentExecutionBackend): Disposable {
    const backendId = backend.id.trim()
    if (backendId.length === 0) {
      throw createSubagentError(
        SubagentErrorCode.INVALID_INPUT,
        'Execution backend id must be a non-empty string',
        HTTP_STATUS_BAD_REQUEST,
      )
    }
    if (this.#backends.has(backendId)) {
      throw createSubagentError(
        SubagentErrorCode.BACKEND_DUPLICATE,
        `Execution backend "${backendId}" is already registered`,
        HTTP_STATUS_CONFLICT,
        false,
        { backendId },
      )
    }
    this.#backends.set(backendId, backend)
    return () => {
      if (this.#backends.get(backendId) === backend) {
        this.#backends.delete(backendId)
      }
    }
  }

  /**
   * Look up a registered execution backend by exact `backendId`.
   *
   * @param backendId - Backend identifier (e.g. `'in-process'` or custom ACP ID).
   * @returns Matching {@link AgentExecutionBackend}, or `undefined` when absent.
   */
  getBackend(backendId: string): AgentExecutionBackend | undefined {
    return this.#backends.get(backendId)
  }

  /**
   * List all registered execution backend identifiers.
   *
   * @returns Frozen array of backend IDs.
   */
  listBackends(): readonly string[] {
    return Object.freeze([...this.#backends.keys()])
  }

  /**
   * Subscribe to mirrored subagent approval requests targeting parent sessions.
   *
   * @param listener - Callback receiving enriched {@link SubagentMirroredApprovalRequest} payloads.
   * @returns Idempotent {@link Disposable} unsubscribing `listener`.
   */
  onApprovalMirrored(listener: (event: SubagentMirroredApprovalRequest) => void): Disposable {
    this.#approvalMirrorListeners.add(listener)
    return () => {
      this.#approvalMirrorListeners.delete(listener)
    }
  }

  /**
   * Launch a blank-context child subagent (`mode = 'spawn'`) with strictly narrowed tools.
   *
   * @param input - Parent context, task prompt, optional profile/tools/backend, and abort signal.
   * @returns Live {@link SubagentHandle}.
   */
  spawn(input: SubagentSpawnInput): Promise<SubagentHandle> {
    return this.launch({ ...input, mode: SubagentMode.SPAWN })
  }

  /**
   * Launch a forked child subagent (`mode = 'fork'`) seeded strictly from the parent's
   * completed-turn prefix (zero dangling `tool.call` events) with strictly narrowed tools.
   *
   * @param input - Parent context, task prompt, optional profile/tools/backend, and abort signal.
   * @returns Live {@link SubagentHandle}.
   */
  fork(input: SubagentForkInput): Promise<SubagentHandle> {
    return this.launch({ ...input, mode: SubagentMode.FORK })
  }

  /**
   * Unified entry point launching either a `spawn` or `fork` subagent after enforcing all
   * concurrency, depth, profile, and monotonic tool-narrowing guardrails.
   *
   * @param input - Discriminated launch parameters.
   * @returns Live {@link SubagentHandle}.
   */
  async launch(input: LaunchSubagentInput): Promise<SubagentHandle> {
    this.#assertCanAcceptLaunch(input)
    // Reserve the concurrency slot synchronously BEFORE any await so concurrent Promise.all
    // launches can never overshoot maxConcurrentSubagents.
    this.#reserveConcurrencySlot()
    try {
      const plan = await this.#prepareLaunchPlan(input)
      return await this.#startPlannedRun(plan, input)
    } catch (error: unknown) {
      this.#releaseConcurrencySlot()
      throw error
    }
  }

  /**
   * Inspect a tracked subagent run (active or terminal) by `subagentId`.
   *
   * @param subagentId - Subagent run identifier.
   * @returns Frozen {@link SubagentRunRecord}, or `null` if unknown.
   */
  getRun(subagentId: string): SubagentRunRecord | null {
    const run = this.#runsById.get(subagentId)
    return run ? toSubagentRunRecord(run) : null
  }

  /**
   * List all tracked subagent runs, optionally filtered by `parentSessionId`.
   *
   * @param parentSessionId - Optional parent session filter.
   * @returns Frozen list of {@link SubagentRunRecord} snapshots.
   */
  listRuns(parentSessionId?: string): readonly SubagentRunRecord[] {
    return collectRunRecords(this.#runsById, parentSessionId)
  }

  /**
   * List currently running subagents, optionally filtered by `parentSessionId`.
   *
   * @param parentSessionId - Optional parent session filter.
   * @returns Frozen list of active {@link SubagentRunRecord} snapshots.
   */
  listActive(parentSessionId?: string): readonly SubagentRunRecord[] {
    return collectRunRecords(this.#activeRunsById, parentSessionId)
  }

  /**
   * Deterministically cancel a single active subagent by `subagentId` and await convergence.
   *
   * @param subagentId - Target subagent identifier.
   * @param reason - Optional cancellation rationale.
   * @returns `true` if a running subagent was found and cancelled, `false` otherwise.
   */
  async cancel(subagentId: string, reason: string = DEFAULT_CANCEL_REASON): Promise<boolean> {
    const run = this.#activeRunsById.get(subagentId)
    if (!run) return false
    await this.#abortTrackedRun(run, reason)
    return true
  }

  /**
   * Cascade cancellation to every currently active subagent belonging to `parentSessionId`.
   *
   * @param parentSessionId - Parent or root session identifier whose children should abort.
   * @param reason - Optional cancellation rationale.
   * @returns Number of active subagents cancelled.
   */
  async cancelByParent(
    parentSessionId: string,
    reason: string = DEFAULT_PARENT_ABORT_REASON,
  ): Promise<number> {
    const targets = [...this.#activeRunsById.values()].filter(
      (run) => run.parentSessionId === parentSessionId || run.rootSessionId === parentSessionId,
    )
    if (targets.length === 0) return 0
    await Promise.allSettled(targets.map((run) => this.#abortTrackedRun(run, reason)))
    return targets.length
  }

  /**
   * Close launch admission, abort every active subagent, drain in-flight settlement and
   * approval-mirror tasks within `graceMs`, and detach Cordis event listeners.
   *
   * @param options - Optional shutdown reason and drain grace period override.
   */
  async abortAllAndDrain(options: AbortAllSubagentsOptions = {}): Promise<void> {
    this.#isAcceptingLaunches = false
    const reason = options.reason ?? DEFAULT_SHUTDOWN_REASON
    const graceMs = options.graceMs ?? this.#config.shutdownGraceMs

    if (!this.#shutdownController.signal.aborted) {
      this.#shutdownController.abort(createSubagentCancelError(reason))
    }
    const activeRuns = [...this.#activeRunsById.values()]
    for (const run of activeRuns) {
      if (!run.runAbortController.signal.aborted) {
        run.runAbortController.abort(createSubagentCancelError(reason))
      }
    }

    await waitWithGraceTimeout(
      activeRuns.map((run) => run.done),
      graceMs,
    )
    if (this.#pendingBackgroundTasks.size > 0) {
      await waitWithGraceTimeout([...this.#pendingBackgroundTasks], graceMs)
    }
    this.dispose()
  }

  /**
   * Detach Cordis event subscriptions and clear listener sets (idempotent).
   */
  dispose(): void {
    if (this.#isDisposed) return
    this.#isDisposed = true
    this.#isAcceptingLaunches = false
    for (const off of this.#disposers.splice(0).reverse()) {
      off()
    }
    this.#approvalMirrorListeners.clear()
    this.#approvalResolvedMirrorListeners.clear()
  }

  #assertNotStopping(): void {
    if (
      !this.#isAcceptingLaunches ||
      this.#shutdownController.signal.aborted ||
      this.#appender.isClosed
    ) {
      throw createSubagentError(
        SubagentErrorCode.MANAGER_STOPPING,
        'SubagentManager is shutting down and cannot accept new launches',
        HTTP_STATUS_SERVICE_UNAVAILABLE,
        true,
      )
    }
  }

  #assertCanAcceptLaunch(input: LaunchSubagentInput): void {
    if (!this.#config.isEnabled) {
      throw createSubagentError(
        SubagentErrorCode.DISABLED,
        'Subagent execution is disabled by configuration',
        HTTP_STATUS_FORBIDDEN,
      )
    }
    this.#assertNotStopping()
    if (input.signal?.aborted) {
      throw createSubagentCancelError(extractSubagentAbortReason(input.signal))
    }
    if (input.prompt.trim().length === 0) {
      throw createSubagentError(
        SubagentErrorCode.INVALID_INPUT,
        'Subagent prompt must be a non-empty string',
        HTTP_STATUS_BAD_REQUEST,
      )
    }
  }

  #reserveConcurrencySlot(): void {
    if (this.#inFlightSlotCount >= this.#config.maxConcurrentSubagents) {
      throw createSubagentError(
        SubagentErrorCode.CONCURRENCY_LIMIT,
        `Active subagent concurrency limit reached (${String(this.#config.maxConcurrentSubagents)})`,
        HTTP_STATUS_TOO_MANY_REQUESTS,
        true,
        {
          activeCount: this.#inFlightSlotCount,
          maxConcurrentSubagents: this.#config.maxConcurrentSubagents,
        },
      )
    }
    this.#inFlightSlotCount += 1
  }

  #releaseConcurrencySlot(): void {
    this.#inFlightSlotCount = Math.max(0, this.#inFlightSlotCount - 1)
  }

  #resolveDefaultBackend(options: SubagentManagerOptions): AgentExecutionBackend {
    if (options.defaultBackend) {
      return options.defaultBackend
    }
    return createInProcessAgentBackend({
      ctx: options.ctx,
      llm: options.llm,
      appender: options.appender,
      inbox: options.inbox,
      toolRegistry: options.toolRegistry,
      approvalBroker: options.approvalBroker,
      promptComposer: options.promptComposer,
      loopConfig: options.loopConfig,
      sandboxMode: options.sandboxMode,
      sandboxPolicy: options.sandboxPolicy,
      sandboxBackend: options.sandboxBackend,
      workspaceRoot: options.workspaceRoot,
      isAutoApproveLowRiskReadOnly: options.isAutoApproveLowRiskReadOnly,
      checkSkillGate: options.checkSkillGate,
      skillRegistry: options.skillRegistry,
      spillToolOutput: options.spillToolOutput,
      compaction: options.compaction,
      tokenMeter: options.tokenMeter,
      defaultContextWindow: options.defaultContextWindow,
      now: this.#now,
    })
  }

  async #ensureDiskProfilesLoaded(): Promise<void> {
    if (this.#hasLoadedDiskProfiles) return
    await (this.#reloadProfilesPromise ?? this.reloadProfiles())
  }

  async #resolveGuardedLineage(
    parentSessionId: string,
  ): Promise<{ readonly lineage: SessionLineage; readonly childDepth: number }> {
    const lineage = await resolveSessionLineage(this.#appender, parentSessionId)
    const childDepth = lineage.depth + 1
    if (childDepth > this.#config.maxSubagentDepth) {
      throw createSubagentError(
        SubagentErrorCode.DEPTH_EXCEEDED,
        `Subagent depth ${String(childDepth)} exceeds maximum allowed depth ${String(this.#config.maxSubagentDepth)}`,
        HTTP_STATUS_FORBIDDEN,
        false,
        {
          parentSessionId,
          parentDepth: lineage.depth,
          requestedDepth: childDepth,
          maxSubagentDepth: this.#config.maxSubagentDepth,
        },
      )
    }
    return { lineage, childDepth }
  }

  #resolveBackendOrThrow(requestedBackendId?: string): AgentExecutionBackend {
    const backendId = requestedBackendId ?? this.#defaultBackendId
    const backend = this.#backends.get(backendId)
    if (!backend) {
      throw createSubagentError(
        SubagentErrorCode.BACKEND_NOT_FOUND,
        `Subagent execution backend "${backendId}" is not registered`,
        HTTP_STATUS_NOT_FOUND,
        false,
        { backendId },
      )
    }
    return backend
  }

  async #prepareLaunchPlan(input: LaunchSubagentInput): Promise<ResolvedLaunchPlan> {
    const { lineage, childDepth } = await this.#resolveGuardedLineage(input.parentSessionId)
    const backend = this.#resolveBackendOrThrow(input.backendId)
    const profile = await this.#resolveOptionalProfile(input.profileName)
    const parentAllowedTools = await this.#resolveEffectiveParentToolCeiling(input)
    const allowedTools = narrowSubagentAllowedTools({
      parentAllowedTools,
      profileAllowedTools: profile?.allowedTools,
      requestedAllowedTools: input.allowedTools,
    })

    const maxSteps = validateMaxStepsOverride(
      input.maxSteps,
      profile?.maxSteps ?? this.#config.defaultMaxSteps,
    )
    const modelId = input.modelId ?? profile?.modelId ?? lineage.session.modelId
    const systemPrompt = combineSystemPrompts(profile?.systemPrompt, input.systemPrompt)

    const workingDirectory = normalizeOptionalTrimmedString(
      input.workingDirectory ?? this.#resolveParentWorkingDirectory?.(input.parentSessionId),
    )

    return {
      subagentId: generateUuidV7(this.#now()),
      mode: input.mode,
      backend,
      profile,
      lineage,
      childDepth,
      modelId,
      maxSteps,
      systemPrompt,
      allowedTools,
      isBackground: input.isBackground === true,
      workingDirectory,
    }
  }

  async #resolveOptionalProfile(
    profileName: string | undefined,
  ): Promise<SubagentProfile | undefined> {
    if (profileName === undefined) return undefined
    const inlineMatch = this.#profileRegistry.getProfile(profileName)
    if (inlineMatch) return inlineMatch

    await this.#ensureDiskProfilesLoaded()
    const profile = this.#profileRegistry.getProfile(profileName)
    if (!profile) {
      throw createSubagentError(
        SubagentErrorCode.PROFILE_NOT_FOUND,
        `Subagent profile "${profileName}" was not found`,
        HTTP_STATUS_NOT_FOUND,
        false,
        { profileName },
      )
    }
    return profile
  }

  async #resolveEffectiveParentToolCeiling(
    input: SubagentLaunchCommonInput,
  ): Promise<readonly string[]> {
    const trackedParent = this.#runsBySessionId.get(input.parentSessionId)
    let resolvedParentTools: readonly string[]
    if (this.#resolveParentAllowedTools) {
      const authoritativeParentTools = await this.#resolveParentAllowedTools(
        input.parentSessionId,
        input.principal,
      )
      resolvedParentTools =
        input.parentAllowedTools !== undefined
          ? intersectOrderedToolLists(authoritativeParentTools, input.parentAllowedTools)
          : authoritativeParentTools
    } else if (input.parentAllowedTools !== undefined) {
      resolvedParentTools = input.parentAllowedTools
    } else {
      // Fail closed: default ceiling exposes only immediately visible eager tools, never unactivated deferred tools.
      resolvedParentTools = this.#toolRegistry
        .list({ includeDeferred: false })
        .map((tool) => tool.name)
    }

    if (trackedParent) {
      return intersectOrderedToolLists(trackedParent.allowedTools, resolvedParentTools)
    }
    return resolvedParentTools
  }

  async #startPlannedRun(
    plan: ResolvedLaunchPlan,
    input: LaunchSubagentInput,
  ): Promise<SubagentHandle> {
    this.#assertNotStopping()
    input.signal?.throwIfAborted()
    const startedAt = this.#now()
    const childSession = await this.#createChildSession(plan, startedAt)
    const seededMessages = await this.#seedChildSessionIfFork(plan, childSession.id)

    const runAbortController = new AbortController()
    const combinedSignal = this.#buildCombinedSignal(runAbortController.signal, input.signal)
    const tracked = this.#createTrackedRun(
      plan,
      childSession.id,
      input,
      startedAt,
      runAbortController,
    )

    this.#runsById.set(tracked.subagentId, tracked)
    this.#runsBySessionId.set(tracked.subagentSessionId, tracked)
    this.#activeRunsById.set(tracked.subagentId, tracked)

    const request = this.#buildExecutionRequest(
      plan,
      childSession.id,
      input,
      seededMessages,
      combinedSignal,
    )
    let execution: AgentBackendExecution
    try {
      execution = await plan.backend.launch(request)
    } catch (error: unknown) {
      this.#markLaunchFailure(tracked, error)
      throw error
    }

    tracked.execution = execution
    tracked.done = this.#bindRunSettlement(tracked, execution)
    return this.#createPublicHandle(tracked)
  }

  async #createChildSession(
    plan: ResolvedLaunchPlan,
    createdAt: number,
  ): Promise<AgentSessionRecord> {
    const parent = plan.lineage.session
    return this.#appender.createSession({
      conversationKey: `${SUBAGENT_CONVERSATION_KEY_PREFIX}${plan.subagentId}`,
      platform: parent.platform,
      botId: parent.botId,
      channelId: parent.channelId,
      threadId: parent.threadId,
      ownerUserId: parent.ownerUserId,
      parentSessionId: parent.id,
      modelId: plan.modelId,
      createdAt,
    })
  }

  async #seedChildSessionIfFork(
    plan: ResolvedLaunchPlan,
    childSessionId: string,
  ): Promise<ReturnType<typeof deriveMessages>> {
    if (plan.mode !== SubagentMode.FORK) {
      return Object.freeze([])
    }
    const parentEvents = await this.#appender.loadEventsFromLatestReplace(plan.lineage.session.id)
    const prefix = extractCompletedTurnPrefix(parentEvents)
    await seedForkedSessionEvents(this.#appender, childSessionId, prefix.events)
    return deriveMessages(prefix.events)
  }

  #buildCombinedSignal(runSignal: AbortSignal, parentSignal?: AbortSignal): AbortSignal {
    const signals = parentSignal
      ? [this.#shutdownController.signal, runSignal, parentSignal]
      : [this.#shutdownController.signal, runSignal]
    return AbortSignal.any(signals)
  }

  #createTrackedRun(
    plan: ResolvedLaunchPlan,
    childSessionId: string,
    input: LaunchSubagentInput,
    startedAt: number,
    runAbortController: AbortController,
  ): TrackedSubagentRun {
    return {
      subagentId: plan.subagentId,
      subagentSessionId: childSessionId,
      parentSessionId: plan.lineage.session.id,
      parentTurnId: input.parentTurnId,
      rootSessionId: plan.lineage.rootSessionId,
      mode: plan.mode,
      backendId: plan.backend.id,
      profileName: plan.profile?.name,
      modelId: plan.modelId,
      depth: plan.childDepth,
      isBackground: plan.isBackground,
      allowedTools: plan.allowedTools,
      maxSteps: plan.maxSteps,
      principal: Object.freeze({ ...input.principal }),
      startedAt,
      runAbortController,
      status: SubagentRunStatus.RUNNING,
      completedAt: null,
      result: null,
      execution: null,
      done: Promise.resolve({} as SubagentResult),
    }
  }

  #buildExecutionRequest(
    plan: ResolvedLaunchPlan,
    childSessionId: string,
    input: LaunchSubagentInput,
    seededMessages: ReturnType<typeof deriveMessages>,
    signal: AbortSignal,
  ): AgentExecutionRequest {
    return Object.freeze({
      subagentId: plan.subagentId,
      subagentSessionId: childSessionId,
      parentSessionId: plan.lineage.session.id,
      parentTurnId: input.parentTurnId,
      rootSessionId: plan.lineage.rootSessionId,
      mode: plan.mode,
      depth: plan.childDepth,
      principal: Object.freeze({ ...input.principal }),
      prompt: input.prompt,
      modelId: plan.modelId,
      profileName: plan.profile?.name,
      allowedTools: plan.allowedTools,
      maxSteps: plan.maxSteps,
      systemPrompt: plan.systemPrompt,
      isBackground: plan.isBackground,
      seededMessages,
      signal,
      ...(plan.workingDirectory !== undefined ? { workingDirectory: plan.workingDirectory } : {}),
      metadata: input.metadata,
    })
  }

  #markLaunchFailure(tracked: TrackedSubagentRun, error: unknown): void {
    const failure = this.#buildFallbackErrorResult(tracked, error)
    tracked.status = failure.status
    tracked.completedAt = failure.completedAt
    tracked.result = failure
    this.#activeRunsById.delete(tracked.subagentId)
  }

  #bindRunSettlement(
    tracked: TrackedSubagentRun,
    execution: AgentBackendExecution,
  ): Promise<SubagentResult> {
    return execution.done
      .catch((error: unknown) => this.#buildFallbackErrorResult(tracked, error))
      .then(async (result) => {
        tracked.status = result.status
        tracked.completedAt = result.completedAt
        tracked.result = result
        this.#activeRunsById.delete(tracked.subagentId)
        this.#releaseConcurrencySlot()

        if (tracked.isBackground) {
          await this.#deliverResultToParentInbox(tracked, result)
        }
        return result
      })
  }

  #buildFallbackErrorResult(tracked: TrackedSubagentRun, error: unknown): SubagentResult {
    const completedAt = this.#now()
    const errorMessage = formatErrorMessage(error)
    const errorCode = ElysiaError.is(error) ? error.code : SubagentErrorCode.ACP_UNAVAILABLE
    return Object.freeze({
      subagentId: tracked.subagentId,
      subagentSessionId: tracked.subagentSessionId,
      parentSessionId: tracked.parentSessionId,
      rootSessionId: tracked.rootSessionId,
      mode: tracked.mode,
      depth: tracked.depth,
      status: SubagentRunStatus.ERROR,
      summary: errorMessage,
      stepCount: 0,
      usage: EMPTY_TOKEN_USAGE_BUCKETS,
      errorCode,
      errorMessage,
      completedAt,
    })
  }

  #createPublicHandle(tracked: TrackedSubagentRun): SubagentHandle {
    return Object.freeze({
      subagentId: tracked.subagentId,
      subagentSessionId: tracked.subagentSessionId,
      parentSessionId: tracked.parentSessionId,
      rootSessionId: tracked.rootSessionId,
      mode: tracked.mode,
      depth: tracked.depth,
      isBackground: tracked.isBackground,
      allowedTools: tracked.allowedTools,
      done: tracked.done,
      cancel: async (reason: string = DEFAULT_CANCEL_REASON): Promise<void> => {
        await this.#abortTrackedRun(tracked, reason)
      },
    })
  }

  async #abortTrackedRun(run: TrackedSubagentRun, reason: string): Promise<void> {
    if (!run.runAbortController.signal.aborted) {
      run.runAbortController.abort(createSubagentCancelError(reason))
    }
    if (run.execution) {
      await run.execution.cancel(reason).catch(() => {})
    }
    await run.done
  }

  async #deliverResultToParentInbox(
    tracked: TrackedSubagentRun,
    result: SubagentResult,
  ): Promise<void> {
    if (this.#deliveredInboxSubagentIds.has(tracked.subagentId)) return
    this.#deliveredInboxSubagentIds.add(tracked.subagentId)
    if (this.#appender.isClosed) return

    try {
      const parentSession = await this.#appender.getSession(tracked.parentSessionId)
      if (!parentSession || parentSession.status === AgentSessionStatus.ARCHIVED) {
        return
      }
      const inboxId = `${SUBAGENT_INBOX_ID_PREFIX}${tracked.subagentId}`
      const existingEvents = await this.#appender.loadEventsByTypes(
        tracked.parentSessionId,
        INBOX_ENQUEUED_EVENT_TYPES,
      )
      const isAlreadyDelivered = existingEvents.some((event) => event.payload.inboxId === inboxId)
      if (isAlreadyDelivered) return

      await this.#inbox.enqueue({
        sessionId: tracked.parentSessionId,
        inboxId,
        requestedMode: InboxMode.FOLLOWUP,
        principal: tracked.principal,
        content: [
          {
            type: ContentBlockType.TEXT,
            text: formatSubagentInboxSummary(result, tracked.profileName),
          },
        ],
        metadata: buildSubagentInboxMetadata(tracked, result),
      })
      this.#onParentInboxEnqueued?.(tracked.parentSessionId)
    } catch (error: unknown) {
      this.#logger.warn(
        { err: error, subagentId: tracked.subagentId, parentSessionId: tracked.parentSessionId },
        'failed to deliver background subagent result to parent DurableInbox',
      )
    }
  }

  #attachEventMirrors(): void {
    this.#disposers.push(
      this.#ctx.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
        this.#handleApprovalRequested(event)
      }),
      this.#ctx.on(AgentEventName.APPROVAL_RESOLVED, (event) => {
        this.#handleApprovalResolved(event)
      }),
      this.#ctx.on(AgentEventName.TURN_END, (event) => {
        this.#handleTurnEnd(event)
      }),
    )
  }

  #handleApprovalRequested(event: ApprovalRequestEvent): void {
    if (this.#mirroredRequestApprovalIds.has(event.approvalId)) return
    const tracked = this.#runsBySessionId.get(event.sessionId)
    if (!tracked) return

    this.#mirroredRequestApprovalIds.add(event.approvalId)
    const mirrored = buildMirroredApprovalRequest(event, tracked)
    this.#trackBackgroundTask(this.#mirrorApprovalRequested(tracked, event, mirrored))
  }

  #handleApprovalResolved(event: ApprovalResolvedEvent): void {
    if (this.#mirroredResolvedApprovalIds.has(event.approvalId)) return
    const tracked = this.#runsBySessionId.get(event.sessionId)
    if (!tracked) return

    this.#mirroredResolvedApprovalIds.add(event.approvalId)
    const mirrored = buildMirroredApprovalResolved(event, tracked)
    this.#trackBackgroundTask(this.#mirrorApprovalResolved(tracked, event, mirrored))
  }

  async #mirrorApprovalRequested(
    tracked: TrackedSubagentRun,
    rawEvent: ApprovalRequestEvent,
    mirrored: SubagentMirroredApprovalRequest,
  ): Promise<void> {
    const isPersisted = await this.#persistParentApprovalRequested(tracked, rawEvent, mirrored)
    if (!isPersisted || this.#isDisposed) return
    this.#broadcastMirroredApproval(
      AgentEventName.APPROVAL_REQUESTED,
      mirrored,
      () => {
        this.#ctx.events.emit(AgentEventName.APPROVAL_REQUESTED, mirrored)
      },
      this.#approvalMirrorListeners,
    )
  }

  async #mirrorApprovalResolved(
    tracked: TrackedSubagentRun,
    rawEvent: ApprovalResolvedEvent,
    mirrored: SubagentMirroredApprovalResolved,
  ): Promise<void> {
    const isPersisted = await this.#persistParentApprovalResolved(tracked, rawEvent)
    if (!isPersisted || this.#isDisposed) return
    this.#broadcastMirroredApproval(
      AgentEventName.APPROVAL_RESOLVED,
      mirrored,
      () => {
        this.#ctx.events.emit(AgentEventName.APPROVAL_RESOLVED, mirrored)
      },
      this.#approvalResolvedMirrorListeners,
    )
  }

  #broadcastMirroredApproval<
    TEvent extends SubagentMirroredApprovalRequest | SubagentMirroredApprovalResolved,
  >(
    eventName: typeof AgentEventName.APPROVAL_REQUESTED | typeof AgentEventName.APPROVAL_RESOLVED,
    mirrored: TEvent,
    emitToBus: () => void,
    listeners: ReadonlySet<(event: TEvent) => void>,
  ): void {
    try {
      emitToBus()
    } catch (error: unknown) {
      this.#logger.error(
        {
          err: error,
          approvalId: mirrored.approvalId,
          parentSessionId: mirrored.parentSessionId,
          eventName,
        },
        'mirrored subagent approval bus listener failed',
      )
    }

    for (const listener of [...listeners]) {
      try {
        listener(mirrored)
      } catch (error: unknown) {
        this.#logger.error(
          {
            err: error,
            approvalId: mirrored.approvalId,
            parentSessionId: mirrored.parentSessionId,
            eventName,
          },
          'mirrored subagent approval callback failed',
        )
      }
    }
  }

  #handleTurnEnd(event: AgentTurnEndEvent): void {
    if (event.outcome.finalPhase !== TurnPhase.ABORTED) return
    const reason = event.outcome.errorMessage ?? DEFAULT_PARENT_ABORT_REASON
    for (const run of this.#activeRunsById.values()) {
      if (!run.isBackground && run.parentTurnId === event.turnId) {
        this.#trackBackgroundTask(this.#abortTrackedRun(run, reason))
      }
    }
  }

  #persistParentApprovalRequested(
    tracked: TrackedSubagentRun,
    rawEvent: ApprovalRequestEvent,
    mirrored: SubagentMirroredApprovalRequest,
  ): Promise<boolean> {
    return this.#appendParentEphemeralAuditEvent(
      tracked,
      AgentEventType.TOOL_APPROVAL_REQUESTED,
      {
        approvalId: mirrored.approvalId,
        parentSessionId: tracked.parentSessionId,
        rootSessionId: tracked.rootSessionId,
        subagentId: tracked.subagentId,
        subagentSessionId: tracked.subagentSessionId,
        subagentTurnId: rawEvent.turnId,
        toolCallId: rawEvent.toolCallId,
        toolName: rawEvent.toolName,
        normalizedArgs: rawEvent.normalizedArgs,
        riskLevel: rawEvent.riskLevel,
        requestedByUserId: rawEvent.requestedByUserId,
        justification: rawEvent.justification ?? null,
        expiresAt: rawEvent.expiresAt,
        isMirroredFromSubagent: true,
      },
      this.#now(),
      'failed to record mirrored subagent approval request on parent session',
    )
  }

  #persistParentApprovalResolved(
    tracked: TrackedSubagentRun,
    rawEvent: ApprovalResolvedEvent,
  ): Promise<boolean> {
    return this.#appendParentEphemeralAuditEvent(
      tracked,
      AgentEventType.TOOL_APPROVAL_RESOLVED,
      {
        approvalId: rawEvent.approvalId,
        parentSessionId: tracked.parentSessionId,
        rootSessionId: tracked.rootSessionId,
        subagentId: tracked.subagentId,
        subagentSessionId: tracked.subagentSessionId,
        toolCallId: rawEvent.toolCallId,
        toolName: rawEvent.toolName,
        status: rawEvent.status,
        resolvedByUserId: rawEvent.resolvedByUserId,
        reason: rawEvent.reason ?? null,
        isMirroredFromSubagent: true,
      },
      rawEvent.resolvedAt,
      'failed to record mirrored subagent approval resolution on parent session',
    )
  }

  async #appendParentEphemeralAuditEvent(
    tracked: TrackedSubagentRun,
    type: AgentEventType,
    payload: Readonly<Record<string, unknown>>,
    createdAt: number,
    errorMessage: string,
  ): Promise<boolean> {
    if (this.#appender.isClosed) {
      this.#logger.error(
        { approvalId: payload.approvalId, parentSessionId: tracked.parentSessionId },
        `${errorMessage}: event appender is closed`,
      )
      return false
    }
    try {
      await this.#appender.append({
        sessionId: tracked.parentSessionId,
        turnId: tracked.parentTurnId,
        stepId: null,
        type,
        surface: EventSurface.EPHEMERAL,
        payload,
        createdAt,
      })
      return true
    } catch (error: unknown) {
      this.#logger.error(
        { err: error, approvalId: payload.approvalId, parentSessionId: tracked.parentSessionId },
        errorMessage,
      )
      return false
    }
  }

  #trackBackgroundTask(promise: Promise<void>): void {
    const tracked = promise
      .catch((error: unknown) => {
        this.#logger.warn({ err: error }, 'subagent background task failed')
      })
      .finally(() => {
        this.#pendingBackgroundTasks.delete(tracked)
      })
    this.#pendingBackgroundTasks.add(tracked)
  }
}

/**
 * Factory creating a configured {@link SubagentManager} instance.
 *
 * @param options - Runtime services, guardrails config, profiles, and backends.
 * @returns Initialized {@link SubagentManager}.
 */
export function createSubagentManager(options: SubagentManagerOptions): SubagentManager {
  return new SubagentManager(options)
}
