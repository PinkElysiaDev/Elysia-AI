import { AgentSessionStatus, EventSurface } from '@elysia-ai/database'
import { type Context, ElysiaError } from '@elysia-ai/kernel'
import { getTotalTokens, type TokenMeter } from '../llm/token-meter.ts'
import {
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  type LlmMessage,
  type LlmServiceApi,
  type TokenUsageBuckets,
} from '../llm/types.ts'
import type { DurableInbox } from '../loop/inbox.ts'
import { TurnMachine } from '../loop/turn-machine.ts'
import {
  AgentErrorCode,
  type AgentLoopConfig,
  AgentLoopConfigSchema,
  type TurnOutcome,
  TurnPhase,
} from '../loop/types.ts'
import type { CompactionEngine } from '../memory/compaction.ts'
import { PromptComposer } from '../prompt/composer.ts'
import type { SkillRegistry } from '../prompt/skills.ts'
import { type EventAppender, generateUuidV7 } from '../session/store.ts'
import { AgentEventType, type AppendEventInput } from '../session/types.ts'
import type { ApprovalBroker } from '../tools/approvals.ts'
import {
  createFiveGateToolPipeline,
  type SkillGateValidator,
  type ToolOutputSpillHandler,
} from '../tools/pipeline.ts'
import { formatErrorMessage, raceWithAbortSignal } from '../tools/pipeline-shared.ts'
import { createToolRegistry, type ToolRegistry } from '../tools/registry.ts'
import type { SandboxBackend, SandboxPolicy } from '../tools/sandbox/types.ts'
import type { SandboxMode } from '../tools/types.ts'
import {
  type AgentBackendExecution,
  type AgentExecutionBackend,
  type AgentExecutionRequest,
  createSubagentCancelError,
  createSubagentError,
  extractSubagentAbortReason,
  IN_PROCESS_SUBAGENT_BACKEND_ID,
  isRecursiveSubagentTool,
  SubagentErrorCode,
  type SubagentMode,
  type SubagentResult,
  SubagentRunStatus,
  type SubagentTerminalStatus,
} from './types.ts'

const DEFAULT_CANCEL_REASON = 'subagent_cancelled'
const HTTP_STATUS_BAD_REQUEST = 400
const ABORT_ERROR_NAME = 'AbortError'
const ABORT_EVENT_NAME = 'abort' as const

/**
 * Construction dependencies for {@link InProcessAgentBackend}.
 */
export interface InProcessAgentBackendOptions {
  /** Owning Cordis context for `agent/*` and `tools/*` waterfall dispatch. */
  readonly ctx: Context
  /** Model-neutral LLM streaming service (`ctx.llm`). */
  readonly llm: LlmServiceApi
  /** Shared append-only event store persisting child `agent_sessions` and `agent_events`. */
  readonly appender: EventAppender
  /** Durable Inbox instance bound to `appender` for child Turn steering support. */
  readonly inbox: DurableInbox
  /** Authoritative parent {@link ToolRegistry} from which narrowed child tool sets are projected. */
  readonly toolRegistry: ToolRegistry
  /** Optional shared {@link ApprovalBroker} enabling G3 approvals inside subagents. */
  readonly approvalBroker?: ApprovalBroker
  /** Optional {@link PromptComposer} used by child {@link TurnMachine} instances. */
  readonly promptComposer?: PromptComposer
  /** Optional base {@link AgentLoopConfig} overrides applied to child turns. */
  readonly loopConfig?: Partial<AgentLoopConfig>
  /** Optional default sandbox mode applied to child tool pipelines. */
  readonly sandboxMode?: SandboxMode
  /** Optional declarative OS sandbox policy enforced fail-closed across child G3 and G4. */
  readonly sandboxPolicy?: SandboxPolicy
  /** Optional OS sandbox backend verified fail-closed before child G4 tool execution. */
  readonly sandboxBackend?: SandboxBackend
  /** Optional workspace root forwarded to child tool pipelines. */
  readonly workspaceRoot?: string
  /** Whether `needsApproval: 'auto'` low/medium non-destructive tools auto-approve (default `true`). */
  readonly isAutoApproveLowRiskReadOnly?: boolean
  /** Optional G1 428 skill-gate validator hook forwarded to child tool pipelines. */
  readonly checkSkillGate?: SkillGateValidator
  /** Optional `SKILL.md` registry contributing `<skills-catalog>` index items to child turns. */
  readonly skillRegistry?: SkillRegistry
  /** Optional G4 output spill handler capturing oversized child tool results off-band. */
  readonly spillToolOutput?: ToolOutputSpillHandler
  /** Optional three-tier progressive compaction engine (L1/L2/L3) forwarded to child turns. */
  readonly compaction?: CompactionEngine
  /** Optional per-session API usage token meter forwarded to child turns. */
  readonly tokenMeter?: TokenMeter
  /** Optional fallback context window ceiling for child turns. */
  readonly defaultContextWindow?: number
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

/**
 * Serializable JSON payload transmitted across an out-of-process ACP (Agent Client Protocol) seam.
 */
export interface AcpPromptEnvelope {
  readonly subagentId: string
  readonly subagentSessionId: string
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly mode: SubagentMode
  readonly depth: number
  readonly modelId: string
  readonly profileName?: string
  readonly prompt: string
  readonly allowedTools: readonly string[]
  readonly maxSteps: number
  readonly systemPrompt?: string
  readonly seededMessages: readonly LlmMessage[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Structured terminal response returned by an out-of-process {@link AcpTransport}.
 */
export interface AcpExecutionResult {
  readonly status: SubagentTerminalStatus
  readonly summary: string
  readonly stepCount?: number
  readonly usage?: TokenUsageBuckets
  readonly errorCode?: string
  readonly errorMessage?: string
}

/**
 * Transport contract plugged into {@link createAcpAgentBackend} to bridge external ACP runtimes.
 */
export interface AcpTransport {
  /** Execute a serialized {@link AcpPromptEnvelope} out-of-process until completion or `signal` abort. */
  execute(envelope: AcpPromptEnvelope, signal: AbortSignal): Promise<AcpExecutionResult>
  /** Optional out-of-band cancellation notification forwarded to the external runtime. */
  cancel?(subagentId: string, reason: string): Promise<void>
}

/**
 * Configuration options for constructing an {@link AcpAgentBackendBase} subclass or transport adapter.
 */
export interface AcpAgentBackendOptions {
  /** Unique backend identifier registered on `SubagentManager` (e.g. `'acp-external'`). */
  readonly id: string
  /** Optional {@link EventAppender} used to persist external ACP run transcripts into child sessions. */
  readonly appender?: EventAppender
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

/**
 * Options accepted by {@link createAcpAgentBackend}.
 */
export interface CreateAcpAgentBackendOptions extends AcpAgentBackendOptions {
  /** Concrete out-of-process transport implementation. */
  readonly transport: AcpTransport
}

function isAbortLikeError(signal: AbortSignal, error: unknown): boolean {
  if (signal.aborted) return true
  if (ElysiaError.is(error)) {
    return error.code === AgentErrorCode.TURN_CANCELLED
  }
  return error instanceof Error && error.name === ABORT_ERROR_NAME
}

function buildSubagentTurnMetadata(
  request: AgentExecutionRequest,
): Readonly<Record<string, unknown>> {
  const metadata: Record<string, unknown> = {
    ...(request.metadata ?? {}),
    subagentId: request.subagentId,
    parentSessionId: request.parentSessionId,
    parentTurnId: request.parentTurnId,
    rootSessionId: request.rootSessionId,
    mode: request.mode,
    depth: request.depth,
    isBackground: request.isBackground,
  }
  if (request.profileName !== undefined) {
    metadata.profileName = request.profileName
  }
  return Object.freeze(metadata)
}

function mapTurnPhaseToTerminalStatus(phase: TurnOutcome['finalPhase']): SubagentTerminalStatus {
  if (phase === TurnPhase.COMPLETED) return SubagentRunStatus.COMPLETED
  if (phase === TurnPhase.ABORTED) return SubagentRunStatus.ABORTED
  return SubagentRunStatus.ERROR
}

function mapTurnOutcomeToSubagentResult(
  request: AgentExecutionRequest,
  outcome: TurnOutcome,
  completedAt: number,
): SubagentResult {
  const summary =
    outcome.finalText.trim().length > 0
      ? outcome.finalText
      : (outcome.errorMessage ?? `Subagent finished with status "${outcome.finalPhase}"`)

  return Object.freeze({
    subagentId: request.subagentId,
    subagentSessionId: request.subagentSessionId,
    parentSessionId: request.parentSessionId,
    rootSessionId: request.rootSessionId,
    mode: request.mode,
    depth: request.depth,
    status: mapTurnPhaseToTerminalStatus(outcome.finalPhase),
    summary,
    stepCount: outcome.stepCount,
    usage: outcome.usage,
    errorCode: outcome.errorCode,
    errorMessage: outcome.errorMessage,
    completedAt,
  })
}

/**
 * Construct an isolated child {@link ToolRegistry} containing ONLY entries permitted by
 * `allowedTools` and unconditionally excluding recursive `subagent.*` tools.
 *
 * Explicit allowlisted deferred tools are projected with `deferred: false` so the subagent
 * model can invoke the exact subset granted by its parent without requiring parent `ToolSearch`.
 *
 * @param sourceRegistry - Parent authoritative {@link ToolRegistry}.
 * @param allowedTools - Monotonically narrowed tool allowlist for this child subagent.
 * @returns Fresh isolated {@link ToolRegistry} bound to the child execution.
 */
export function createNarrowedChildToolRegistry(
  sourceRegistry: ToolRegistry,
  allowedTools: readonly string[],
): ToolRegistry {
  const childRegistry = createToolRegistry()
  for (const toolName of allowedTools) {
    if (isRecursiveSubagentTool(toolName) || childRegistry.has(toolName)) continue
    const entry = sourceRegistry.get(toolName)
    if (!entry) continue
    childRegistry.register({ ...entry, deferred: false })
  }
  return childRegistry
}

/**
 * Default built-in in-process subagent execution backend (`id = 'in-process'`).
 *
 * Runs each subagent on its own dedicated persisted `agent_sessions` row using an isolated
 * narrowed {@link ToolRegistry}, a child {@link FiveGateToolPipeline}, and a deterministic
 * 10-state {@link TurnMachine} wired to parent cancellation signals and shared {@link ApprovalBroker}.
 */
export class InProcessAgentBackend implements AgentExecutionBackend {
  /** Authoritative backend identifier for built-in in-process execution. */
  readonly id = IN_PROCESS_SUBAGENT_BACKEND_ID
  /** Transport classification indicating in-process execution. */
  readonly kind = 'in-process' as const

  readonly #options: InProcessAgentBackendOptions
  readonly #promptComposer: PromptComposer
  readonly #now: () => number

  /**
   * Construct an {@link InProcessAgentBackend}.
   *
   * @param options - Core agent runtime dependencies (`ctx`, `llm`, `appender`, `inbox`, `toolRegistry`).
   */
  constructor(options: InProcessAgentBackendOptions) {
    this.#options = options
    this.#promptComposer = options.promptComposer ?? new PromptComposer()
    this.#now = options.now ?? Date.now
  }

  /**
   * Launch an isolated in-process child {@link TurnMachine} on `request.subagentSessionId`.
   *
   * @param request - Validated execution specification produced by {@link SubagentManager}.
   * @returns Live {@link AgentBackendExecution} handle exposing `done` and `cancel()`.
   */
  async launch(request: AgentExecutionRequest): Promise<AgentBackendExecution> {
    request.signal.throwIfAborted()

    const childRegistry = createNarrowedChildToolRegistry(
      this.#options.toolRegistry,
      request.allowedTools,
    )
    const localAbortController = new AbortController()
    const combinedSignal = AbortSignal.any([request.signal, localAbortController.signal])
    const machine = this.#createChildTurnMachine(request, childRegistry, combinedSignal)

    const done = machine
      .run()
      .then((outcome) => mapTurnOutcomeToSubagentResult(request, outcome, this.#now()))
      .finally(() => {
        childRegistry.clear()
      })

    return Object.freeze({
      done,
      cancel: async (reason: string = DEFAULT_CANCEL_REASON): Promise<void> => {
        if (!localAbortController.signal.aborted) {
          localAbortController.abort(createSubagentCancelError(reason))
        }
        await done
      },
    })
  }

  #createChildTurnMachine(
    request: AgentExecutionRequest,
    childRegistry: ToolRegistry,
    combinedSignal: AbortSignal,
  ): TurnMachine {
    const loopConfig = AgentLoopConfigSchema.parse({
      ...this.#options.loopConfig,
      maxStepsPerTurn: request.maxSteps,
    })
    const childPipeline = createFiveGateToolPipeline(this.#options.ctx, childRegistry, {
      approvalBroker: this.#options.approvalBroker,
      defaultToolTimeoutMs: loopConfig.defaultToolTimeoutMs,
      maxParallelToolsPerStep: loopConfig.maxParallelToolsPerStep,
      sandboxMode: this.#options.sandboxMode,
      sandboxPolicy: this.#options.sandboxPolicy,
      sandboxBackend: this.#options.sandboxBackend,
      workspaceRoot: this.#options.workspaceRoot,
      isAutoApproveLowRiskReadOnly: this.#options.isAutoApproveLowRiskReadOnly,
      checkSkillGate: this.#options.checkSkillGate,
      spillToolOutput: this.#options.spillToolOutput,
    })

    return new TurnMachine({
      ctx: this.#options.ctx,
      llm: this.#options.llm,
      appender: this.#options.appender,
      inbox: this.#options.inbox,
      registry: childRegistry,
      pipeline: childPipeline,
      promptComposer: this.#promptComposer,
      config: loopConfig,
      compaction: this.#options.compaction,
      skillRegistry: this.#options.skillRegistry,
      tokenMeter: this.#options.tokenMeter,
      defaultContextWindow: this.#options.defaultContextWindow,
      sessionId: request.subagentSessionId,
      turnId: generateUuidV7(this.#now()),
      modelId: request.modelId,
      initialContent: Object.freeze([{ type: ContentBlockType.TEXT, text: request.prompt }]),
      principal: request.principal,
      signal: combinedSignal,
      systemSections: request.systemPrompt ? [request.systemPrompt] : undefined,
      ...(request.workingDirectory !== undefined
        ? { workingDirectory: request.workingDirectory }
        : {}),
      metadata: buildSubagentTurnMetadata(request),
      now: this.#now,
    })
  }
}

/**
 * Factory creating the built-in {@link InProcessAgentBackend}.
 *
 * @param options - Core agent runtime dependencies.
 * @returns Configured {@link InProcessAgentBackend}.
 */
export function createInProcessAgentBackend(
  options: InProcessAgentBackendOptions,
): InProcessAgentBackend {
  return new InProcessAgentBackend(options)
}

function buildAcpPromptEnvelope(request: AgentExecutionRequest): AcpPromptEnvelope {
  const safeTools = request.allowedTools.filter((toolName) => !isRecursiveSubagentTool(toolName))
  return Object.freeze({
    subagentId: request.subagentId,
    subagentSessionId: request.subagentSessionId,
    parentSessionId: request.parentSessionId,
    rootSessionId: request.rootSessionId,
    mode: request.mode,
    depth: request.depth,
    modelId: request.modelId,
    profileName: request.profileName,
    prompt: request.prompt,
    allowedTools: Object.freeze(safeTools),
    maxSteps: request.maxSteps,
    systemPrompt: request.systemPrompt,
    seededMessages: request.seededMessages,
    metadata: request.metadata,
  })
}

function resolveTerminalAcpEventType(status: SubagentTerminalStatus): AgentEventType {
  if (status === SubagentRunStatus.COMPLETED) return AgentEventType.TURN_COMPLETED
  if (status === SubagentRunStatus.ABORTED) return AgentEventType.TURN_ABORTED
  return AgentEventType.TURN_ERROR
}

function buildAcpTextEvent(
  sessionId: string,
  turnId: string,
  type: AgentEventType,
  payload: Readonly<Record<string, unknown>>,
  createdAt: number,
): AppendEventInput {
  return {
    sessionId,
    turnId,
    stepId: null,
    type,
    surface: EventSurface.APPEND,
    payload,
    createdAt,
  }
}

function buildAcpTerminalEvent(
  sessionId: string,
  turnId: string,
  result: SubagentResult,
): AppendEventInput {
  return {
    sessionId,
    turnId,
    stepId: null,
    type: resolveTerminalAcpEventType(result.status),
    surface: EventSurface.EPHEMERAL,
    payload: {
      stepCount: result.stepCount,
      usage: result.usage,
      errorCode: result.errorCode ?? null,
      errorMessage: result.errorMessage ?? null,
    },
    createdAt: result.completedAt,
  }
}

function buildTerminalAcpSessionEvents(
  request: AgentExecutionRequest,
  result: SubagentResult,
  turnId: string,
  startedAt: number,
): readonly AppendEventInput[] {
  const events: AppendEventInput[] = [
    buildAcpTextEvent(
      request.subagentSessionId,
      turnId,
      AgentEventType.USER_MESSAGE,
      {
        content: [{ type: ContentBlockType.TEXT, text: request.prompt }],
        principal: request.principal,
      },
      startedAt,
    ),
  ]

  if (result.status === SubagentRunStatus.COMPLETED && result.summary.length > 0) {
    events.push(
      buildAcpTextEvent(
        request.subagentSessionId,
        turnId,
        AgentEventType.ASSISTANT_MESSAGE,
        {
          content: [{ type: ContentBlockType.TEXT, text: result.summary }],
          model: request.modelId,
        },
        result.completedAt,
      ),
    )
  }

  events.push(buildAcpTerminalEvent(request.subagentSessionId, turnId, result))
  return events
}

async function persistAcpSessionSummary(
  appender: EventAppender | undefined,
  request: AgentExecutionRequest,
  result: SubagentResult,
  startedAt: number,
): Promise<void> {
  if (!appender || appender.isClosed) return
  const turnId = generateUuidV7(startedAt)
  const nextSessionStatus =
    result.status === SubagentRunStatus.ERROR ? AgentSessionStatus.ERROR : AgentSessionStatus.IDLE
  await appender.appendBatchInSession(
    request.subagentSessionId,
    buildTerminalAcpSessionEvents(request, result, turnId, startedAt),
    { nextSessionStatus },
  )
  if (getTotalTokens(result.usage) > 0) {
    await appender.addSessionTokenUsage(request.subagentSessionId, result.usage, result.completedAt)
  }
}

/**
 * Abstract out-of-process ACP (Agent Client Protocol) backend base class.
 *
 * Standardizes envelope serialization, defense-in-depth tool filtering, unswallowable
 * `AbortSignal` racing, deterministic `SubagentResult` normalization, and optional child
 * session transcript persistence for external agent runtimes.
 */
export abstract class AcpAgentBackendBase implements AgentExecutionBackend {
  /** Unique backend identifier registered on {@link SubagentManager}. */
  readonly id: string
  /** Transport classification indicating out-of-process ACP integration. */
  readonly kind = 'acp' as const

  readonly #appender: EventAppender | undefined
  readonly #now: () => number

  /**
   * Construct an {@link AcpAgentBackendBase}.
   *
   * @param options - Backend ID, optional event appender for session logging, and clock.
   */
  constructor(options: AcpAgentBackendOptions) {
    const trimmedId = options.id.trim()
    if (trimmedId.length === 0) {
      throw createSubagentError(
        SubagentErrorCode.INVALID_INPUT,
        'ACP backend id must be a non-empty string',
        HTTP_STATUS_BAD_REQUEST,
      )
    }
    this.id = trimmedId
    this.#appender = options.appender
    this.#now = options.now ?? Date.now
  }

  /**
   * Launch an out-of-process ACP execution for `request`.
   *
   * @param request - Validated execution specification produced by {@link SubagentManager}.
   * @returns Live {@link AgentBackendExecution} handle exposing `done` and `cancel()`.
   */
  async launch(request: AgentExecutionRequest): Promise<AgentBackendExecution> {
    request.signal.throwIfAborted()
    const startedAt = this.#now()
    const envelope = buildAcpPromptEnvelope(request)
    const localAbortController = new AbortController()
    const combinedSignal = AbortSignal.any([request.signal, localAbortController.signal])
    const onCombinedAbort = (): void => {
      const reason = extractSubagentAbortReason(combinedSignal)
      void Promise.resolve(this.cancelRemote?.(request.subagentId, reason)).catch(() => {})
    }
    combinedSignal.addEventListener(ABORT_EVENT_NAME, onCombinedAbort, { once: true })

    const done = this.#executeAndConverge(request, envelope, combinedSignal, startedAt).finally(
      () => {
        combinedSignal.removeEventListener(ABORT_EVENT_NAME, onCombinedAbort)
      },
    )
    return Object.freeze({
      done,
      cancel: async (reason: string = DEFAULT_CANCEL_REASON): Promise<void> => {
        if (!localAbortController.signal.aborted) {
          localAbortController.abort(createSubagentCancelError(reason))
        }
        await done
      },
    })
  }

  /**
   * Execute `envelope` on the underlying out-of-process ACP transport until settled or aborted.
   *
   * @param envelope - Serializable prompt, narrowed allowlist, and seeded fork messages.
   * @param signal - Combined cancellation signal.
   * @returns Normalized remote execution outcome.
   */
  protected abstract executeRemote(
    envelope: AcpPromptEnvelope,
    signal: AbortSignal,
  ): Promise<AcpExecutionResult>

  /**
   * Optional hook sending an out-of-band cancellation message to the external ACP process.
   *
   * @param _subagentId - Target subagent identifier.
   * @param _reason - Cancellation reason text.
   */
  protected cancelRemote?(_subagentId: string, _reason: string): Promise<void>

  async #executeAndConverge(
    request: AgentExecutionRequest,
    envelope: AcpPromptEnvelope,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<SubagentResult> {
    let result: SubagentResult
    try {
      const remote = await raceWithAbortSignal(this.executeRemote(envelope, signal), signal)
      signal.throwIfAborted()
      result = this.#normalizeRemoteResult(request, remote)
    } catch (error: unknown) {
      result = this.#normalizeFailureResult(request, signal, error)
    }

    await persistAcpSessionSummary(this.#appender, request, result, startedAt).catch(() => {})
    return result
  }

  #normalizeRemoteResult(
    request: AgentExecutionRequest,
    remote: AcpExecutionResult,
  ): SubagentResult {
    return Object.freeze({
      subagentId: request.subagentId,
      subagentSessionId: request.subagentSessionId,
      parentSessionId: request.parentSessionId,
      rootSessionId: request.rootSessionId,
      mode: request.mode,
      depth: request.depth,
      status: remote.status,
      summary: remote.summary,
      stepCount: remote.stepCount ?? 0,
      usage: remote.usage ?? EMPTY_TOKEN_USAGE_BUCKETS,
      errorCode: remote.errorCode,
      errorMessage: remote.errorMessage,
      completedAt: this.#now(),
    })
  }

  #normalizeFailureResult(
    request: AgentExecutionRequest,
    signal: AbortSignal,
    error: unknown,
  ): SubagentResult {
    const isAborted = isAbortLikeError(signal, error)
    const reason = isAborted ? extractSubagentAbortReason(signal, error) : formatErrorMessage(error)
    const errorCode = isAborted
      ? AgentErrorCode.TURN_CANCELLED
      : ElysiaError.is(error)
        ? error.code
        : SubagentErrorCode.ACP_UNAVAILABLE

    return Object.freeze({
      subagentId: request.subagentId,
      subagentSessionId: request.subagentSessionId,
      parentSessionId: request.parentSessionId,
      rootSessionId: request.rootSessionId,
      mode: request.mode,
      depth: request.depth,
      status: isAborted ? SubagentRunStatus.ABORTED : SubagentRunStatus.ERROR,
      summary: reason,
      stepCount: 0,
      usage: EMPTY_TOKEN_USAGE_BUCKETS,
      errorCode,
      errorMessage: reason,
      completedAt: this.#now(),
    })
  }
}

class TransportBackedAcpBackend extends AcpAgentBackendBase {
  readonly #transport: AcpTransport

  constructor(options: CreateAcpAgentBackendOptions) {
    super(options)
    this.#transport = options.transport
  }

  protected override executeRemote(
    envelope: AcpPromptEnvelope,
    signal: AbortSignal,
  ): Promise<AcpExecutionResult> {
    return this.#transport.execute(envelope, signal)
  }

  protected override async cancelRemote(subagentId: string, reason: string): Promise<void> {
    await this.#transport.cancel?.(subagentId, reason)
  }
}

/**
 * Create a pluggable out-of-process ACP {@link AgentExecutionBackend} backed by `options.transport`.
 *
 * @param options - Backend ID, concrete {@link AcpTransport}, optional appender, and clock.
 * @returns Configured {@link AgentExecutionBackend} ready for `SubagentManager.registerBackend()`.
 */
export function createAcpAgentBackend(
  options: CreateAcpAgentBackendOptions,
): AgentExecutionBackend {
  return new TransportBackedAcpBackend(options)
}
