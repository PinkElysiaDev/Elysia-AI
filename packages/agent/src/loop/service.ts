import path from 'node:path'
import {
  AgentSessionStatus,
  ApprovalStatus,
  EventSurface,
  MemoryNamespaceType,
} from '@elysia-ai/database'
import {
  type Context,
  createSecretRedactor,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  type IdentityUsersMergedEvent,
  isPlainRecord,
  type PageResult,
  type SecretRedactor,
  Service,
} from '@elysia-ai/kernel'
import { TokenMeter } from '../llm/token-meter.ts'
import {
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  type LlmToolDefinition,
} from '../llm/types.ts'
import type { McpHeaderResolver } from '../mcp/http-transport.ts'
import { McpManager, type McpManagerConfigInput, type McpTransportFactory } from '../mcp/manager.ts'
import type { McpManagerApi, McpProvider } from '../mcp/types.ts'
import {
  type CompactionConfig,
  CompactionConfigSchema,
  type CompactionEngine,
  type CompactionSummarizerFn,
  createCompactionEngine,
  createLlmCompactionSummarizer,
} from '../memory/compaction.ts'
import {
  createDreamConsolidator,
  type DreamConfig,
  type DreamConsolidator,
} from '../memory/dream.ts'
import {
  createEventBackedCursorStore,
  createLlmMemoryExtractor,
  createMemoryExtractor,
  type ExtractionConfig,
  type ExtractionSessionContext,
  type MemoryCandidateExtractorFn,
  type MemoryExtractor,
} from '../memory/extraction.ts'
import {
  createMemoryService,
  formatScopedNamespaceId,
  type MemoryNamespaceCoordinate,
  MemoryScene,
  type MemoryService,
  type MemoryServiceConfig,
} from '../memory/service.ts'
import type {
  AgentContextContributor,
  DreamConsolidatorApi,
  MemoryExtractorApi,
  MemoryProvider,
  MemoryProviderBundle,
  MemoryServiceApi,
} from '../memory/spi.ts'
import { createSpillStore, type SpillConfig, type SpillStore } from '../memory/spill.ts'
import { PromptComposer } from '../prompt/composer.ts'
import {
  createSkillReadTool,
  extractLoadedSkillsFromMessages,
  SKILL_READ_TOOL_NAME,
  SkillErrorCode,
  type SkillLoadedAuditInfo,
  SkillRegistry,
  type SkillRootDescriptor,
  type SkillsConfig,
  SkillsConfigSchema,
} from '../prompt/skills.ts'
import { deriveMessages, formatSpillLocatorSummary } from '../session/projection.ts'
import {
  buildRecoveredToolResultEvent,
  buildRehydratedApprovalAbortedEvent,
  buildRehydratedApprovalCompletedEvent,
  buildRehydratedApprovalErrorResultEvent,
  extractRecoveredApprovalOriginContext,
  type RecoveredApprovalOriginContext,
  recoverCrashedSessions,
} from '../session/recovery.ts'
import { EventAppender, generateUuidV7 } from '../session/store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type AgentSessionRecord,
  type AppendEventInput,
  type CrashRecoveryReport,
  type PrincipalRef,
  SessionErrorCode,
} from '../session/types.ts'
import {
  type AgentExecutionBackend,
  createInProcessAgentBackend,
  createSubagentManager,
  extractCompletedTurnPrefix,
  type SubagentForkInput,
  type SubagentHandle,
  type SubagentManager,
  type SubagentMirroredApprovalRequest,
  type SubagentMirroredApprovalResolved,
  type SubagentProfileRootDescriptor,
  type SubagentRunRecord,
  SubagentRunStatus,
  type SubagentSpawnInput,
  type SubagentsConfig,
  seedForkedSessionEvents,
} from '../subagents/index.ts'
import {
  type ApprovalBroker,
  type ApprovalBrokerResolveResult,
  type ApprovalRecordView,
  type ApprovalWaitResult,
  createApprovalBroker,
  type EditedArgsValidationRequest,
  type EditedArgsValidationResult,
  type ListPendingApprovalsFilter,
  type ResolveApprovalWithSourceInput,
} from '../tools/approvals.ts'
import {
  createFiveGateToolPipeline,
  type FiveGateStepOptions,
  type FiveGateToolPipeline,
  type ResolvedSandboxPolicy,
  redactToolExecutionResult,
  type SkillGateCheckRequest,
  type SkillGateCheckResult,
  type SkillGateValidator,
  type ToolOutputSpillContext,
} from '../tools/pipeline.ts'
import {
  createToolNamespaceGrant,
  createToolRegistry,
  type ToolRegistry,
} from '../tools/registry.ts'
import type { SandboxBackend, SandboxPolicy } from '../tools/sandbox/index.ts'
import { createToolSearch, type ToolSearch, type ToolSearchOptions } from '../tools/tool-search.ts'
import {
  type PendingApprovalView,
  type SandboxMode,
  type ToolBatchExecutionItem,
  type ToolCallRequest,
  type ToolEntry,
  type ToolEntryMetadata,
  ToolErrorCode,
  type ToolExecutionResult,
  type ToolListFilter,
  type ToolRegistryChangeListener,
} from '../tools/types.ts'
import { createDurableInbox, type DurableInbox, KeyedSerialLock } from './inbox.ts'
import { TurnMachine } from './turn-machine.ts'
import {
  type ActiveTurnSnapshot,
  AgentErrorCode,
  AgentEventName,
  type AgentLoopConfig,
  AgentLoopConfigSchema,
  type AgentServiceApi,
  type AgentStepContext,
  type AgentThreadView,
  type AgentTurnEndEvent,
  type CreateAgentSessionInput,
  InboxMode,
  type ListSessionEventsQuery,
  type PendingInboxItem,
  type SubmitTurnInput,
  type TurnHandle,
  type TurnOutcome,
  TurnPhase,
} from './types.ts'

const AGENT_SERVICE_KEY = 'agent' as const
const AGENT_LOGGER_SCOPE = 'agent'
const AGENT_LIFECYCLE_EFFECT_LABEL = 'agent:loop-lifecycle'
const DEFAULT_CONTEXT_CONTRIBUTOR_PRIORITY = 100
const DEFAULT_SHUTDOWN_ABORT_REASON = 'service_shutdown'
const DEFAULT_MANUAL_CANCEL_REASON = 'turn_cancelled'
const SESSION_ARCHIVED_CANCEL_REASON = 'session_archived'
const ABORT_EVENT_NAME = 'abort' as const
const DATA_DIR_SEGMENT = 'data'
const SPILLS_DIR_SEGMENT = 'spills'
const EMPTY_LOADED_TEXT_SEPARATOR = '\n'
const DIRECT_KEY_PREFIX = 'dm:'
const DIRECT_KEY_SEGMENT = ':dm:'
const GROUP_KEY_SEGMENT = ':group:'
const CLI_PLATFORM_NAME = 'cli'
const FUSION_TARGET_METADATA_KEY = 'fusionTarget'
const FUSION_SCOPE_METADATA_KEY = 'fusionScope'
const FUSION_ALLOWED_TOOLS_METADATA_KEY = 'fusionAllowedTools'
const DEFAULT_DREAM_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1_000
const DEFAULT_SPILL_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1_000
const MIN_MAINTENANCE_INTERVAL_MS = 10

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_CLIENT_CLOSED = 499
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const REMAINING_PENDING_CHECK_LIMIT = 1

const BUILTIN_TOOL_SEARCH_GRANT = createToolNamespaceGrant(['tool_search'])
const BUILTIN_SKILL_GRANT = createToolNamespaceGrant(['skill.'])
const BUILTIN_SUBAGENT_GRANT = createToolNamespaceGrant(['subagent.'])

/**
 * Optional configuration overrides accepted by {@link AgentService}.
 */
export interface AgentServiceOptions {
  /** Optional partial loop budget overrides merged over live `ctx.config.agent` defaults. */
  readonly loopConfig?: Partial<AgentLoopConfig>
  /** Optional default sandbox mode reported in tool execution contexts. */
  readonly sandboxMode?: SandboxMode
  /** Optional declarative OS sandbox policy forwarded to G3/G4 tool execution. */
  readonly sandboxPolicy?: SandboxPolicy
  /** Optional OS sandbox backend verified Fail-Closed before G4 when sandbox isolation is active. */
  readonly sandboxBackend?: SandboxBackend
  /** Optional workspace root forwarded to `ToolEntry.resolveInput`, `SkillRegistry`, and `SpillStore`. */
  readonly workspaceRoot?: string
  /** Optional custom {@link PromptComposer} instance. */
  readonly promptComposer?: PromptComposer
  /** Optional shared {@link SecretRedactor} scrubbing secrets persisted in approval records. */
  readonly redactor?: SecretRedactor
  /** Optional approval expiration timeout override in milliseconds. */
  readonly approvalTimeoutMs?: number
  /** Optional background approval expiry sweep interval override in milliseconds. */
  readonly approvalSweepIntervalMs?: number
  /** Whether `needsApproval: 'auto'` low/medium non-destructive tools auto-approve (default `true`). */
  readonly isAutoApproveLowRiskReadOnly?: boolean
  /** Override `agent.toolsSecurity.allowSelfApproval` (defaults to config value / `true`). */
  readonly allowSelfApproval?: boolean
  /** Optional `ToolSearch` limit overrides (excluding `registry`). */
  readonly toolSearch?: Omit<ToolSearchOptions, 'registry'>
  /** Optional directory path overriding `data/spills/` for {@link SpillStore}. */
  readonly spillDir?: string
  /** Optional {@link SpillStore} threshold, preview, and TTL overrides. */
  readonly spillConfig?: Partial<SpillConfig>
  /** Optional three-tier {@link CompactionEngine} configuration overrides. */
  readonly compactionConfig?: Partial<CompactionConfig>
  /** Optional custom summarization callback overriding `ctx.llm.complete()` during compaction. */
  readonly compactionSummarizer?: CompactionSummarizerFn
  /** Optional {@link MemoryService} recall budget overrides. */
  readonly memoryConfig?: Partial<MemoryServiceConfig>
  /** Optional {@link MemoryExtractor} debouncing and trust-boundary overrides. */
  readonly extractionConfig?: Partial<ExtractionConfig>
  /** Optional custom candidate extractor overriding `ctx.llm.complete()` during extraction. */
  readonly memoryCandidateExtractor?: MemoryCandidateExtractorFn
  /** Optional {@link DreamConsolidator} deduplication and pruning overrides. */
  readonly dreamConfig?: Partial<DreamConfig>
  /** Optional periodic interval (ms) for background `DreamConsolidator.runDream()` sweeps (defaults to 6h). */
  readonly dreamSweepIntervalMs?: number
  /** Optional periodic interval (ms) for background `SpillStore.cleanupExpired()` sweeps (defaults to 6h). */
  readonly spillCleanupIntervalMs?: number
  /** Optional `SKILL.md` discovery, catalog token budget, and 428 gate overrides. */
  readonly skillsConfig?: Partial<SkillsConfig>
  /** Optional explicit ordered skill scan roots overriding `skillsConfig.roots`. */
  readonly skillRoots?: readonly (string | SkillRootDescriptor)[]
  /** Optional MCP server declarations and reconnect/timeout settings. */
  readonly mcpConfig?: Partial<McpManagerConfigInput>
  /** Optional custom MCP transport factory overriding built-in `stdio`/HTTP transports. */
  readonly mcpTransportFactory?: McpTransportFactory
  /** Optional dynamic HTTP header resolver for Streamable HTTP MCP servers. */
  readonly mcpResolveHeaders?: (serverId: string) => McpHeaderResolver | undefined
  /** Optional subagent concurrency, depth, step-budget, and profile-root overrides. */
  readonly subagentsConfig?: Partial<SubagentsConfig>
  /** Optional explicit ordered subagent Markdown profile scan roots overriding `subagentsConfig.profileRoots`. */
  readonly subagentProfileRoots?: readonly (string | SubagentProfileRootDescriptor)[]
  /** Optional custom default subagent execution backend replacing built-in in-process execution. */
  readonly subagentDefaultBackend?: AgentExecutionBackend
  /** Optional additional pluggable execution backends registered on {@link SubagentManager} (e.g. ACP adapters). */
  readonly subagentBackends?: readonly AgentExecutionBackend[]
  /** Optional hook invoked whenever a subagent G3 approval request is mirrored to its parent session. */
  readonly onSubagentApprovalMirrored?: (event: SubagentMirroredApprovalRequest) => void
  /** Optional hook invoked whenever a mirrored subagent G3 approval resolves. */
  readonly onSubagentApprovalResolvedMirrored?: (event: SubagentMirroredApprovalResolved) => void
  /** Optional fallback context window ceiling used when model metadata is unavailable. */
  readonly defaultContextWindow?: number
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface ActiveAgentRuntime {
  readonly appender: EventAppender
  readonly inbox: DurableInbox
  readonly approvalBroker: ApprovalBroker
  readonly spillStore: SpillStore
  readonly tokenMeter: TokenMeter
  readonly compaction: CompactionEngine
  readonly memoryService: MemoryService
  readonly memoryExtractor: MemoryExtractor
  readonly dreamConsolidator: DreamConsolidator
  readonly skillRegistry: SkillRegistry
  readonly mcpManager: McpManager
  readonly toolSearch: ToolSearch
  readonly pipeline: FiveGateToolPipeline
  readonly subagentManager: SubagentManager
}

interface SubagentSubsystemDeps {
  readonly appender: EventAppender
  readonly inbox: DurableInbox
  readonly spillStore: SpillStore
  readonly tokenMeter: TokenMeter
  readonly compaction: CompactionEngine
  readonly approvalBroker: ApprovalBroker
  readonly skillRegistry: SkillRegistry
  readonly toolSearch: ToolSearch
  readonly checkSkillGate: SkillGateValidator | undefined
  readonly logger: ReturnType<Context['logger']>
}

interface StartedSubsystemsHandle {
  readonly stopApprovalSweeper: Disposable
  readonly stopTurnEndMemoryHook: Disposable
  readonly stopIdentityMergeHook: Disposable
  readonly stopMaintenanceTimers: Disposable
  readonly builtinToolDisposables: readonly Disposable[]
}

interface ActiveTurnEntry {
  readonly turnId: string
  readonly sessionId: string
  readonly principal: PrincipalRef
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly startedAt: number
  readonly abortController: AbortController
  readonly done: Promise<TurnOutcome>
  phase: TurnPhase
  stepCount: number
}

interface FollowupWaiter {
  readonly inboxId: string
  readonly sessionId: string
  readonly promise: Promise<TurnOutcome>
  readonly resolve: (outcome: TurnOutcome) => void
  readonly externalSignal?: AbortSignal
  readonly detachSignalListener: () => void
  isCancelled: boolean
}

function extractSignalAbortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason
  if (typeof reason === 'string' && reason.trim().length > 0) {
    return reason.trim()
  }
  if (reason instanceof Error && reason.message.trim().length > 0) {
    return reason.message.trim()
  }
  return DEFAULT_MANUAL_CANCEL_REASON
}

function createAbortReasonError(reason: string): ElysiaError {
  return new ElysiaError({
    code: AgentErrorCode.TURN_CANCELLED,
    domain: ErrorDomain.AGENT,
    message: reason,
    httpStatus: HTTP_STATUS_CLIENT_CLOSED,
    retryable: false,
  })
}

function createCancelledOutcome(sessionId: string, turnId: string, reason: string): TurnOutcome {
  return Object.freeze({
    turnId,
    sessionId,
    finalPhase: TurnPhase.ABORTED,
    stepCount: 0,
    finalText: '',
    usage: EMPTY_TOKEN_USAGE_BUCKETS,
    errorCode: AgentErrorCode.TURN_CANCELLED,
    errorMessage: reason,
  })
}

function waitWithGraceTimeout(
  promises: readonly Promise<unknown>[],
  graceMs: number,
): Promise<void> {
  if (promises.length === 0) return Promise.resolve()
  let timerId: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<void>((resolve) => {
    timerId = setTimeout(resolve, graceMs)
    timerId.unref?.()
  })
  return Promise.race([Promise.allSettled(promises).then(() => undefined), timeoutPromise]).finally(
    () => {
      if (timerId !== undefined) clearTimeout(timerId)
    },
  )
}

function resolveDefaultSpillDir(
  workspaceRoot: string | undefined,
  overrideSpillDir: string | undefined,
): string {
  if (overrideSpillDir !== undefined && overrideSpillDir.trim().length > 0) {
    return path.resolve(overrideSpillDir)
  }
  return path.resolve(workspaceRoot ?? process.cwd(), DATA_DIR_SEGMENT, SPILLS_DIR_SEGMENT)
}

function checkLoadedSkillsAgainstGate(request: SkillGateCheckRequest): SkillGateCheckResult {
  const missingSkills = request.requiredSkills
    .map((skill) => skill.trim())
    .filter((skill) => skill.length > 0 && !request.loadedSkills.has(skill))
  if (missingSkills.length === 0) {
    return Object.freeze({ isAllowed: true, missingSkills: Object.freeze([]) })
  }
  const callList = missingSkills.map((name) => `${SKILL_READ_TOOL_NAME}({ name: "${name}" })`)
  return Object.freeze({
    isAllowed: false,
    missingSkills: Object.freeze(missingSkills),
    errorCode: SkillErrorCode.SKILL_REQUIRED,
    message:
      `HTTP 428 Precondition Required: required skill(s) [${missingSkills.join(', ')}] ` +
      `must be present in the active context window before calling "${request.toolName}". ` +
      `Invoke ${callList.join(', ')} first and then retry.`,
  })
}

function collectToolResultText(result: ToolExecutionResult): string {
  const textParts: string[] = []
  for (const block of result.content) {
    if (block.type === ContentBlockType.TEXT) {
      textParts.push(block.text)
    }
  }
  return textParts.join(EMPTY_LOADED_TEXT_SEPARATOR)
}

async function spillOversizedToolResult(
  spillStore: SpillStore,
  context: ToolOutputSpillContext,
): Promise<ToolExecutionResult> {
  // SKILL.md bodies are already capped at 256 KiB; keeping successful skill.read inline breaks
  // the HTTP 428 skill-gate deadlock when a skill exceeds the 16 KiB output spill threshold.
  if (context.execution.toolName === SKILL_READ_TOOL_NAME && context.result.ok) {
    return context.result
  }
  const combinedText = collectToolResultText(context.result)
  if (!spillStore.shouldSpill(combinedText)) {
    return context.result
  }

  const captured = await spillStore.captureOutput(combinedText)
  if (captured.isSpilled) {
    const summaryText = formatSpillLocatorSummary(
      context.execution.toolName,
      captured.locator,
      captured.preview,
    )
    return Object.freeze({
      ...context.result,
      content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text: summaryText })]),
      metadata: Object.freeze({
        ...(context.result.metadata ?? {}),
        spill: captured.locator,
        spillPreview: captured.preview,
      }),
    })
  }
  if (captured.isDegraded) {
    return Object.freeze({
      ...context.result,
      content: Object.freeze([
        Object.freeze({ type: ContentBlockType.TEXT, text: captured.preview }),
      ]),
      metadata: Object.freeze({
        ...(context.result.metadata ?? {}),
        spillDegraded: true,
        spillError: captured.errorMessage,
      }),
    })
  }
  return context.result
}

async function recordSkillLoadedAudit(
  appender: EventAppender,
  info: SkillLoadedAuditInfo,
  logger: ReturnType<Context['logger']>,
  now: () => number,
): Promise<void> {
  if (appender.isClosed) return
  try {
    await appender.append({
      sessionId: info.sessionId,
      turnId: info.turnId,
      stepId: info.stepId,
      type: AgentEventType.SKILL_LOADED,
      surface: EventSurface.EPHEMERAL,
      ignorable: 1,
      payload: {
        skillName: info.skillName,
        filePath: info.filePath,
        skillDir: info.skillDir,
        source: info.source,
        toolCallId: info.toolCallId,
      },
      createdAt: now(),
    })
  } catch (error: unknown) {
    logger.warn(
      { err: error, skillName: info.skillName, sessionId: info.sessionId },
      'failed to record skill.loaded audit event',
    )
  }
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function extractMetadataRecord(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): Readonly<Record<string, unknown>> | null {
  if (!metadata) return null
  const candidate = metadata[key]
  return isPlainRecord(candidate) ? candidate : null
}

function extractStringListMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): readonly string[] | undefined {
  const candidate = metadata?.[key]
  if (!Array.isArray(candidate)) return undefined
  return candidate
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

function extractGuildIdFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | null {
  const fusionTarget = extractMetadataRecord(metadata, FUSION_TARGET_METADATA_KEY)
  const fusionScope = extractMetadataRecord(metadata, FUSION_SCOPE_METADATA_KEY)
  return (
    readNonEmptyString(fusionTarget?.guildId) ??
    readNonEmptyString(fusionScope?.guildId) ??
    readNonEmptyString(metadata?.guildId)
  )
}

function resolveSessionMemoryScene(
  session: AgentSessionRecord,
  metadata: Readonly<Record<string, unknown>> | undefined,
  guildId: string | null,
): MemoryScene {
  const fusionTarget = extractMetadataRecord(metadata, FUSION_TARGET_METADATA_KEY)
  if (fusionTarget !== null && typeof fusionTarget.isDirect === 'boolean') {
    return fusionTarget.isDirect
      ? MemoryScene.DIRECT
      : guildId !== null
        ? MemoryScene.GROUP
        : MemoryScene.CHANNEL
  }
  const explicitScene = metadata?.scene
  if (
    explicitScene === MemoryScene.DIRECT ||
    explicitScene === MemoryScene.GROUP ||
    explicitScene === MemoryScene.CHANNEL
  ) {
    return explicitScene
  }
  const isDirectConversationKey =
    session.conversationKey.startsWith(DIRECT_KEY_PREFIX) ||
    session.conversationKey.includes(DIRECT_KEY_SEGMENT) ||
    (session.platform === CLI_PLATFORM_NAME && session.ownerUserId !== null)
  if (isDirectConversationKey) return MemoryScene.DIRECT
  return guildId !== null || session.conversationKey.includes(GROUP_KEY_SEGMENT)
    ? MemoryScene.GROUP
    : MemoryScene.CHANNEL
}

function buildExtractionContextFromSession(
  session: AgentSessionRecord,
  activeTurn: ActiveTurnEntry | undefined,
): ExtractionSessionContext {
  const metadata = activeTurn?.metadata
  const guildId = extractGuildIdFromMetadata(metadata)
  const scene = resolveSessionMemoryScene(session, metadata, guildId)
  const userId =
    readNonEmptyString(activeTurn?.principal.userId) ?? readNonEmptyString(session.ownerUserId)
  return Object.freeze({
    sessionId: session.id,
    scene,
    platform: session.platform,
    guildId,
    channelId: session.channelId,
    userId,
    isAdminSession: activeTurn?.principal.isAdmin === true,
  })
}

function collectSessionMemoryNamespaces(
  context: ExtractionSessionContext,
): readonly MemoryNamespaceCoordinate[] {
  const namespaces: MemoryNamespaceCoordinate[] = []
  if (context.userId && context.userId.trim().length > 0) {
    namespaces.push({ type: MemoryNamespaceType.USER, id: context.userId.trim() })
  }
  if (context.scene === MemoryScene.DIRECT) {
    return namespaces
  }
  if (context.guildId && context.guildId.trim().length > 0) {
    namespaces.push({
      type: MemoryNamespaceType.GUILD,
      id: formatScopedNamespaceId(context.platform, context.guildId),
    })
  }
  if (context.channelId && context.channelId.trim().length > 0) {
    namespaces.push({
      type: MemoryNamespaceType.CHANNEL,
      id: formatScopedNamespaceId(context.platform, context.channelId),
    })
  }
  return namespaces
}

function extractSpillIdsFromEvents(events: readonly AgentEventRecord[], target: Set<string>): void {
  for (const event of events) {
    const spill = event.payload.spill
    if (isPlainRecord(spill) && typeof spill.id === 'string' && spill.id.length > 0) {
      target.add(spill.id)
    }
  }
}

function normalizeMaintenanceIntervalMs(rawMs: number | undefined, fallbackMs: number): number {
  if (rawMs === undefined || !Number.isFinite(rawMs)) return fallbackMs
  return Math.max(MIN_MAINTENANCE_INTERVAL_MS, Math.trunc(rawMs))
}

function startUnrefIntervalTask(
  intervalMs: number,
  runTask: () => Promise<void>,
  trackTask: (task: Promise<void>) => void,
): Disposable {
  let isDisposed = false
  let isRunning = false
  const timer = setInterval(() => {
    if (isDisposed || isRunning) return
    isRunning = true
    const task = runTask().finally(() => {
      isRunning = false
    })
    trackTask(task)
  }, intervalMs)
  timer.unref?.()
  return () => {
    if (isDisposed) return
    isDisposed = true
    clearInterval(timer)
  }
}

/**
 * Core L3 platform-agnostic Agent service (`ctx.agent`).
 *
 * Manages persisted sessions, startup conservative crash recovery, Durable Inbox queuing,
 * concurrent 10-state {@link TurnMachine} execution, and caller-scoped Zod tool registration.
 * Strictly zero dependencies on `@elysia-ai/protocol` or `@elysia-ai/runtime`.
 */
export class AgentService extends Service implements AgentServiceApi {
  /** Authoritative Cordis service key registered on `ctx.agent`. */
  static readonly provide = AGENT_SERVICE_KEY
  /** Required core dependencies ensuring `db`, `llm`, and `config` are `ACTIVE`. */
  static readonly inject = ['db', 'llm', 'config'] as const

  private readonly serviceCtx: Context
  private readonly options: AgentServiceOptions
  private readonly now: () => number
  private readonly toolRegistry: ToolRegistry
  private readonly composer: PromptComposer

  private activeRuntime: ActiveAgentRuntime | null = null
  private attachedMemoryBundle: MemoryProviderBundle | null = null
  private attachedMcpProvider: McpProvider | null = null
  private readonly contextContributors = new Map<string, AgentContextContributor>()
  private recoveryReport: CrashRecoveryReport | null = null
  private isAcceptingTurns = false

  private readonly activeTurnsBySession = new Map<string, ActiveTurnEntry>()
  private readonly activeTurnsById = new Map<string, ActiveTurnEntry>()
  private readonly followupWaiters = new Map<string, FollowupWaiter>()
  private readonly waitingSessionQueue: string[] = []
  private readonly archivingSessions = new Set<string>()
  private readonly sessionAdmissionLocks = new KeyedSerialLock()
  private readonly pendingDispatchTasks = new Set<Promise<void>>()
  private readonly activeMaintenanceTasks = new Set<Promise<void>>()
  private readonly rehydratedApprovalSettledById = new Map<string, Promise<void>>()
  private readonly activeRehydratedExecutionTasks = new Set<Promise<void>>()
  private rehydrationAbortController = new AbortController()
  private startupInboxDrainTimer: ReturnType<typeof setImmediate> | null = null

  /**
   * Construct an {@link AgentService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Active Cordis context with `db`, `llm`, and `config` injected.
   * @param options - Optional loop config, sandbox, prompt composer, and clock overrides.
   */
  constructor(ctx: Context, options?: AgentServiceOptions) {
    super(ctx, AgentService.provide)
    this.serviceCtx = ctx
    this.options = options ?? {}
    this.now = options?.now ?? Date.now
    this.toolRegistry = createToolRegistry({ shouldEnforceReservedNamespaces: true })
    this.composer = options?.promptComposer ?? new PromptComposer()
  }

  /** Segmented system prompt composer used by all TurnMachine steps. */
  get promptComposer(): PromptComposer {
    return this.composer
  }

  /** Result of the startup conservative crash recovery scan, or `null` before initialization. */
  get lastRecoveryReport(): CrashRecoveryReport | null {
    return this.recoveryReport
  }

  /** Persistent cross-channel human approval broker backing Gate 3 (`agent_approvals`). */
  get approvals(): ApprovalBroker {
    return this.requireActiveRuntime().approvalBroker
  }

  /** Session-scoped deferred tool search & schema activation loader (`tool_search`). */
  get toolSearch(): ToolSearch {
    return this.requireActiveRuntime().toolSearch
  }

  /** Immutable disk-backed output spill store (`data/spills/`) for oversized tool results. */
  get spills(): SpillStore {
    return this.requireActiveRuntime().spillStore
  }

  /** Three-tier progressive context compaction engine (L1/L2/L3 reactive compact). */
  get compaction(): CompactionEngine {
    return this.requireActiveRuntime().compaction
  }

  /** Four-dimensional layered long-term memory provider (`@elysia-ai/plugin-memory`). */
  get memory(): MemoryServiceApi {
    return this.attachedMemoryBundle?.memory ?? this.requireActiveRuntime().memoryService
  }

  /** Post-turn coalescing background memory extractor with per-session cursors. */
  get memoryExtractor(): MemoryExtractorApi {
    return this.attachedMemoryBundle?.extractor ?? this.requireActiveRuntime().memoryExtractor
  }

  /** Periodic per-namespace Dream memory consolidator and date normalizer. */
  get dream(): DreamConsolidatorApi {
    return this.attachedMemoryBundle?.dream ?? this.requireActiveRuntime().dreamConsolidator
  }

  /** Multi-root `SKILL.md` discovery registry and safe body loader. */
  get skills(): SkillRegistry {
    return this.requireActiveRuntime().skillRegistry
  }

  /** Multi-server MCP lifecycle coordinator with two-phase generational atomic swaps. */
  get mcp(): McpManagerApi {
    return this.attachedMcpProvider ?? this.requireActiveRuntime().mcpManager
  }

  /**
   * Attach a pluggable long-term memory provider bundle (`@elysia-ai/plugin-memory`) onto `ctx.agent`.
   *
   * @param provider - Standalone {@link MemoryProvider} or full {@link MemoryProviderBundle}.
   * @returns Idempotent cleanup {@link Disposable} detaching this provider.
   */
  attachMemoryProvider(provider: MemoryProvider | MemoryProviderBundle): Disposable {
    const bundle: MemoryProviderBundle =
      'memory' in provider ? provider : Object.freeze({ memory: provider })
    this.attachedMemoryBundle = bundle
    return () => {
      if (this.attachedMemoryBundle === bundle) {
        this.attachedMemoryBundle = null
      }
    }
  }

  /**
   * Attach a pluggable MCP server lifecycle provider (`@elysia-ai/plugin-mcp`) onto `ctx.agent`.
   *
   * @param provider - Active {@link McpProvider} implementation.
   * @returns Idempotent cleanup {@link Disposable} detaching this provider.
   */
  attachMcpProvider(provider: McpProvider): Disposable {
    this.attachedMcpProvider = provider
    return () => {
      if (this.attachedMcpProvider === provider) {
        this.attachedMcpProvider = null
      }
    }
  }

  /**
   * Register a generic pre-step system-context contributor (memory recall, RAG, domain context).
   *
   * Contributors execute in ascending `priority` order during every `agent/pre-step` waterfall.
   *
   * @param contributor - Named contributor producing optional system prompt sections.
   * @returns Idempotent cleanup {@link Disposable}.
   */
  registerContextContributor(contributor: AgentContextContributor): Disposable {
    this.contextContributors.set(contributor.id, contributor)
    return () => {
      if (this.contextContributors.get(contributor.id) === contributor) {
        this.contextContributors.delete(contributor.id)
      }
    }
  }

  /** Return whether any Agent turn is currently active (used for MCP turn-boundary swaps). */
  isInActiveTurn(): boolean {
    return this.activeTurnsBySession.size > 0
  }

  /** Return the authoritative {@link ToolRegistry} backing `ctx.agent` (for generational MCP swaps). */
  getToolRegistry(): ToolRegistry {
    return this.toolRegistry
  }

  /** Return the effective default LLM model identifier configured for Agent turns. */
  getDefaultModel(): string {
    return this.readLoopConfig().defaultModel
  }

  /** Multi-agent `spawn`/`fork` orchestrator, Markdown profile registry, and ACP backend seam. */
  get subagents(): SubagentManager {
    return this.requireActiveRuntime().subagentManager
  }

  /** Effective normalized OS sandbox policy enforced across G3 and G4 tool execution. */
  get activeSandboxPolicy(): ResolvedSandboxPolicy {
    return this.requireActiveRuntime().pipeline.activeSandboxPolicy
  }

  /** Optional OS sandbox backend attached to this service's tool pipeline, if configured. */
  get activeSandboxBackend(): SandboxBackend | undefined {
    return this.requireActiveRuntime().pipeline.activeSandboxBackend
  }

  /**
   * Initialize all M2–M6 Agent subsystems inside a single deterministic LIFO `ctx.effect`:
   * 1) Close ingress gate & cancel unstarted queued followups;
   * 2) Detach approval waiters (preserving pending DB rows), abort/drain subagents & active Turns;
   * 3) Stop expiry sweeper, shut down MCP transports, drain `MemoryExtractor`, & reap sandbox processes;
   * 4) Dispose subagent listeners, clear tool & skill registries, and flush/close `EventAppender`.
   */
  async [Service.init](): Promise<void> {
    const self = this
    await this.serviceCtx.effect(async function* () {
      self.rehydrationAbortController = new AbortController()
      const runtime = self.createActiveRuntime()
      self.activeRuntime = runtime
      yield async () => {
        runtime.subagentManager.dispose()
        self.toolRegistry.clear()
        runtime.skillRegistry.clear()
        await runtime.appender.flushAndClose()
        self.activeRuntime = null
      }

      const started = await self.startRuntimeSubsystems(runtime)
      yield async () => {
        await self.stopRuntimeSubsystems(runtime, started)
      }

      self.recoveryReport = await recoverCrashedSessions({
        db: self.serviceCtx.db,
        appender: runtime.appender,
        logger: self.serviceCtx.logger(AGENT_LOGGER_SCOPE),
        now: self.now,
      })
      self.emitStartupExpiredApprovalEvents(self.recoveryReport)
      await runtime.approvalBroker.sweepExpired()

      yield async () => {
        await self.shutdownActiveWorkAndApprovals(runtime)
      }

      self.isAcceptingTurns = true
      await self.rehydratePendingApprovals(runtime, self.recoveryReport.pendingApprovalIds)
      await self.scheduleStartupInboxDrains(runtime)

      yield () => {
        self.isAcceptingTurns = false
        self.cancelStartupInboxDrainTimer()
        self.cancelAllQueuedFollowups(DEFAULT_SHUTDOWN_ABORT_REASON)
      }
    }, AGENT_LIFECYCLE_EFFECT_LABEL)
  }

  /**
   * Create a new persisted Agent session using the configured default model when omitted.
   *
   * @param input - Opaque session routing metadata and optional model override.
   * @returns Frozen {@link AgentSessionRecord}.
   */
  async createSession(input: CreateAgentSessionInput): Promise<AgentSessionRecord> {
    const { appender } = this.requireActiveRuntime()
    const modelId = input.modelId ?? this.readLoopConfig().defaultModel
    return appender.createSession({ ...input, modelId })
  }

  /**
   * Fork a new persisted Agent session seeded with the completed-turn model-visible prefix
   * of `sourceSessionId` and linked via `parentSessionId = sourceSessionId`.
   *
   * Copies only closed turns (starting from the latest visible compaction `replace` anchor)
   * with guaranteed closed `tool.call`/`tool.result` pairing, without mutating the source session.
   *
   * @param sourceSessionId - Parent `agent_sessions.id` whose completed history prefix is copied.
   * @param input - Routing metadata and optional model override for the new forked session.
   * @returns Frozen {@link AgentSessionRecord} reflecting the newly seeded forked session.
   */
  async forkSession(
    sourceSessionId: string,
    input: CreateAgentSessionInput,
  ): Promise<AgentSessionRecord> {
    const { appender } = this.requireActiveRuntime()
    const sourceSession = await appender.getSession(sourceSessionId)
    if (!sourceSession) {
      throw new ElysiaError({
        code: SessionErrorCode.SESSION_NOT_FOUND,
        domain: ErrorDomain.AGENT,
        message: `Agent session "${sourceSessionId}" does not exist`,
        httpStatus: HTTP_STATUS_NOT_FOUND,
        retryable: false,
        details: { sessionId: sourceSessionId },
      })
    }

    const sourceEvents = await appender.loadEventsFromLatestReplace(sourceSession.id)
    const prefix = extractCompletedTurnPrefix(sourceEvents)
    const modelId = input.modelId ?? sourceSession.modelId
    const created = await appender.createSession({
      ...input,
      modelId,
      parentSessionId: sourceSession.id,
    })
    if (prefix.events.length === 0) {
      return created
    }
    await seedForkedSessionEvents(appender, created.id, prefix.events)
    return (await appender.getSession(created.id)) ?? created
  }

  /**
   * Fetch a persisted Agent session by primary ID.
   *
   * @param sessionId - Target session identifier.
   * @returns Frozen {@link AgentSessionRecord}, or `null` if not found.
   */
  async getSession(sessionId: string): Promise<AgentSessionRecord | null> {
    return this.requireActiveRuntime().appender.getSession(sessionId)
  }

  /**
   * Find the most recently updated non-archived session matching `conversationKey`.
   *
   * @param conversationKey - Logical conversation routing key.
   * @returns Latest matching {@link AgentSessionRecord}, or `null` if none exists.
   */
  async findLatestSession(conversationKey: string): Promise<AgentSessionRecord | null> {
    return this.requireActiveRuntime().appender.findLatestSession(conversationKey)
  }

  /**
   * Archive a session after cancelling all queued followups and any active Turn on it.
   *
   * Serializes with turn admission and inbox draining so no queued turn can race past
   * archival and no caller's `handle.done` promise is left dangling.
   *
   * @param sessionId - Target session identifier.
   */
  async archiveSession(sessionId: string): Promise<void> {
    const { appender } = this.requireActiveRuntime()
    this.archivingSessions.add(sessionId)
    try {
      await this.sessionAdmissionLocks.runExclusive(sessionId, async () => {
        await this.cancelSessionWorkLocked(sessionId, SESSION_ARCHIVED_CANCEL_REASON)
        await appender.archiveSession(sessionId)
      })
    } finally {
      this.archivingSessions.delete(sessionId)
    }
  }

  /**
   * Cancel all queued followups, active child subagents, and any running Turn on a session
   * without archiving the session.
   *
   * Serializes with turn admission via `sessionAdmissionLocks` so subsequent user turns
   * can continue cleanly on the same session once cancellation settles.
   *
   * @param sessionId - Target session identifier.
   * @param reason - Optional cancellation rationale recorded in `turn.aborted`.
   * @returns `true` if at least one active turn, queued followup, or child subagent was cancelled.
   */
  async cancelSession(
    sessionId: string,
    reason: string = DEFAULT_MANUAL_CANCEL_REASON,
  ): Promise<boolean> {
    this.requireActiveRuntime()
    return this.sessionAdmissionLocks.runExclusive(sessionId, () =>
      this.cancelSessionWorkLocked(sessionId, reason),
    )
  }

  private async cancelSessionWorkLocked(sessionId: string, reason: string): Promise<boolean> {
    const { subagentManager } = this.requireActiveRuntime()
    const cancelledWaiters = await this.cancelSessionQueuedWaitersLocked(sessionId, reason)
    const cancelledSubagents = await subagentManager.cancelByParent(sessionId, reason)
    const activeTurn = this.activeTurnsBySession.get(sessionId)
    let cancelledActive = false
    if (activeTurn) {
      activeTurn.abortController.abort(createAbortReasonError(reason))
      await activeTurn.done
      cancelledActive = true
    }
    return cancelledWaiters > 0 || cancelledSubagents > 0 || cancelledActive
  }

  /**
   * Submit a user turn to a session.
   *
   * Executes immediately when the session is idle and global concurrency permits; otherwise
   * persists durably into the session's {@link DurableInbox} (`followup` or authorized `steer`).
   *
   * @param input - Session ID, content blocks, authenticated principal, and optional inbox mode.
   * @returns {@link TurnHandle} exposing `turnId`, `queued`, `inboxMode`, `done`, and `cancel()`.
   */
  async submitTurn(input: SubmitTurnInput): Promise<TurnHandle> {
    this.assertAcceptingTurns()
    if (input.signal?.aborted) {
      throw createAbortReasonError(extractSignalAbortReason(input.signal))
    }
    if (input.content.length === 0) {
      throw new ElysiaError({
        code: AgentErrorCode.INBOX_INVALID,
        domain: ErrorDomain.AGENT,
        message: 'Turn submission content must contain at least one ContentBlock',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        retryable: false,
      })
    }

    return this.sessionAdmissionLocks.runExclusive(input.sessionId, () =>
      this.admitTurnSubmission(input),
    )
  }

  /**
   * Request cancellation of an active or queued Turn by `turnId`.
   *
   * @param turnId - Target Turn identifier.
   * @param reason - Optional cancellation reason recorded in `turn.aborted`.
   * @returns `true` if a matching active or queued Turn was found and cancelled.
   */
  async cancelTurn(
    turnId: string,
    reason: string = DEFAULT_MANUAL_CANCEL_REASON,
  ): Promise<boolean> {
    const active = this.activeTurnsById.get(turnId)
    if (active) {
      active.abortController.abort(createAbortReasonError(reason))
      await active.done
      return true
    }

    const waiter = this.followupWaiters.get(turnId)
    if (!waiter) return false

    return this.sessionAdmissionLocks.runExclusive(waiter.sessionId, async () => {
      const promotedActive = this.activeTurnsById.get(turnId)
      if (promotedActive) {
        promotedActive.abortController.abort(createAbortReasonError(reason))
        await promotedActive.done
        return true
      }
      if (waiter.isCancelled) return false
      await this.finalizeCancelledWaiterLocked(waiter, reason)
      return true
    })
  }

  /**
   * Inspect the currently active Turn on a session, if any.
   *
   * @param sessionId - Target session identifier.
   * @returns Frozen {@link ActiveTurnSnapshot}, or `null` when idle.
   */
  getActiveTurn(sessionId: string): ActiveTurnSnapshot | null {
    const active = this.activeTurnsBySession.get(sessionId)
    if (!active) return null
    return Object.freeze({
      turnId: active.turnId,
      sessionId: active.sessionId,
      phase: active.phase,
      principal: active.principal,
      stepCount: active.stepCount,
      startedAt: active.startedAt,
    })
  }

  /**
   * Paginate persisted session events in ascending `seq` order.
   *
   * @param sessionId - Target session identifier.
   * @param query - Optional `afterSeq`, `cursor`, and `limit` pagination parameters.
   * @returns Cursor-paginated {@link PageResult} of frozen {@link AgentEventRecord} rows.
   */
  async listEvents(
    sessionId: string,
    query?: ListSessionEventsQuery,
  ): Promise<PageResult<AgentEventRecord>> {
    return this.requireActiveRuntime().appender.listEvents(sessionId, query)
  }

  /**
   * Load a composite thread snapshot combining session metadata, paginated events,
   * projected model-visible messages, and active Turn status.
   *
   * @param sessionId - Target session identifier.
   * @param query - Optional pagination query for `events`.
   * @returns Frozen {@link AgentThreadView}, or `null` when the session does not exist.
   */
  async getThread(
    sessionId: string,
    query?: ListSessionEventsQuery,
  ): Promise<AgentThreadView | null> {
    const { appender } = this.requireActiveRuntime()
    const session = await appender.getSession(sessionId)
    if (!session) return null

    const [eventsPage, activeWindow] = await Promise.all([
      appender.listEvents(sessionId, query),
      appender.loadEventsFromLatestReplace(sessionId),
    ])
    return Object.freeze({
      session,
      events: eventsPage.items,
      messages: deriveMessages(activeWindow),
      activeTurn: this.getActiveTurn(sessionId),
      nextCursor: eventsPage.nextCursor,
    })
  }

  /**
   * Register a Zod-validated Agent tool bound to the calling plugin's Cordis `ctx.effect` lifecycle.
   *
   * @param entry - Tool specification with schema, static safety metadata, and handler.
   * @returns Idempotent {@link Disposable} unregistering the tool immediately.
   */
  registerTool<TInput, TResolved = TInput>(entry: ToolEntry<TInput, TResolved>): Disposable {
    return this.toolRegistry.register(entry, this.ctx)
  }

  /**
   * List read-only metadata snapshots for currently registered tools.
   *
   * @param filter - Optional visibility filter controlling deferred tool inclusion.
   * @returns Frozen list of {@link ToolEntryMetadata}.
   */
  listTools(filter?: ToolListFilter): readonly ToolEntryMetadata[] {
    return this.toolRegistry.list(filter)
  }

  /**
   * Project currently registered tools into provider-neutral JSON Schema definitions.
   *
   * @param filter - Optional visibility filter controlling deferred tool inclusion.
   * @returns Frozen list of {@link LlmToolDefinition}.
   */
  listToolDefinitions(filter?: ToolListFilter): readonly LlmToolDefinition[] {
    return this.toolRegistry.toLlmDefinitions(filter)
  }

  /**
   * Subscribe to dynamic tool addition and removal notifications (including MCP atomic swaps).
   *
   * @param listener - Callback invoked whenever a tool enters or leaves the registry.
   * @returns Idempotent {@link Disposable} detaching the listener.
   */
  onToolsChanged(listener: ToolRegistryChangeListener): Disposable {
    return this.toolRegistry.onChange(listener)
  }

  /**
   * Execute a single registered Agent tool directly through the authoritative five-gate
   * pipeline (G1–G5) without running an LLM inference step (for example via Tool-to-Command bridges).
   *
   * @param call - Tool call identifier, target tool name, and raw input object.
   * @param options - Step execution context carrying principal, cancellation signal, and metadata.
   * @returns Settled {@link ToolBatchExecutionItem} after G1–G5 evaluation.
   */
  async executeTool(
    call: ToolCallRequest,
    options: FiveGateStepOptions,
  ): Promise<ToolBatchExecutionItem> {
    return this.requireActiveRuntime().pipeline.executeCall(call, options)
  }

  /**
   * Drain any pending persisted `followup` inbox items for a session (e.g. after crash recovery).
   *
   * @param sessionId - Target session identifier.
   * @returns Handle for the started followup Turn, or `null` if busy or inbox is empty.
   */
  async drainSessionInbox(sessionId: string): Promise<TurnHandle | null> {
    if (!this.isAcceptingTurns) return null
    return this.sessionAdmissionLocks.runExclusive(sessionId, () =>
      this.tryLaunchNextFollowup(sessionId),
    )
  }

  /**
   * Resolve a persisted pending human approval atomically via SQL CAS across channels.
   *
   * @param input - Approval ID, decision, actor user ID, optional reason, edited args, and source.
   * @returns CAS resolution outcome indicating whether this caller won or lost the race.
   */
  async resolveApproval(
    input: ResolveApprovalWithSourceInput,
  ): Promise<ApprovalBrokerResolveResult> {
    const runtime = this.requireActiveRuntime()
    const settled = this.rehydratedApprovalSettledById.get(input.approvalId)
    const outcome = await runtime.approvalBroker.resolveApproval(input)
    if (outcome.status === 'resolved' && settled !== undefined) {
      await settled
    }
    return outcome
  }

  /**
   * List unexpired pending human approval tickets ordered by creation timestamp.
   *
   * @param filter - Optional `sessionId` and `limit` filters.
   * @returns Frozen list of {@link PendingApprovalView} records.
   */
  async listPendingApprovals(
    filter?: ListPendingApprovalsFilter,
  ): Promise<readonly PendingApprovalView[]> {
    return this.requireActiveRuntime().approvalBroker.listPendingApprovals(filter)
  }

  /**
   * Inspect a single persisted approval record (pending or terminal) by ID.
   *
   * @param approvalId - Target approval ticket identifier.
   * @returns Frozen {@link ApprovalRecordView}, or `null` when not found.
   */
  async getApproval(approvalId: string): Promise<ApprovalRecordView | null> {
    return this.requireActiveRuntime().approvalBroker.getApproval(approvalId)
  }

  /**
   * Cancel a pending human approval ticket via atomic SQL CAS.
   *
   * @param approvalId - Target approval ticket identifier.
   * @param resolvedByUserId - Actor or system ID cancelling the approval.
   * @param reason - Optional cancellation explanation.
   * @returns CAS resolution outcome.
   */
  async cancelApproval(
    approvalId: string,
    resolvedByUserId: string,
    reason?: string,
  ): Promise<ApprovalBrokerResolveResult> {
    const runtime = this.requireActiveRuntime()
    const settled = this.rehydratedApprovalSettledById.get(approvalId)
    const outcome = await runtime.approvalBroker.cancelApproval(
      approvalId,
      resolvedByUserId,
      reason,
    )
    if (outcome.status === 'resolved' && settled !== undefined) {
      await settled
    }
    return outcome
  }

  /**
   * Sweep and Fail-Closed expire any pending approval tickets whose `expires_at` has elapsed.
   *
   * @returns Frozen list of expired approval ticket identifiers.
   */
  async sweepExpiredApprovals(): Promise<readonly string[]> {
    const runtime = this.requireActiveRuntime()
    const expiredIds = await runtime.approvalBroker.sweepExpired()
    const pendingSettlements: Promise<void>[] = []
    for (const expiredId of expiredIds) {
      const settled = this.rehydratedApprovalSettledById.get(expiredId)
      if (settled !== undefined) {
        pendingSettlements.push(settled)
      }
    }
    if (pendingSettlements.length > 0) {
      await Promise.allSettled(pendingSettlements)
    }
    return expiredIds
  }

  /**
   * Launch an isolated blank-context child subagent (`mode = 'spawn'`) with monotonically narrowed tools.
   *
   * @param input - Parent session context, prompt, optional profile/tools/backend, and abort signal.
   * @returns Live {@link SubagentHandle}.
   */
  spawnSubagent(input: SubagentSpawnInput): Promise<SubagentHandle> {
    return this.requireActiveRuntime().subagentManager.spawn(input)
  }

  /**
   * Launch a forked child subagent (`mode = 'fork'`) seeded strictly from the parent session's
   * completed-turn prefix (zero dangling `tool.call` events) with monotonically narrowed tools.
   *
   * @param input - Parent session context, prompt, optional profile/tools/backend, and abort signal.
   * @returns Live {@link SubagentHandle}.
   */
  forkSubagent(input: SubagentForkInput): Promise<SubagentHandle> {
    return this.requireActiveRuntime().subagentManager.fork(input)
  }

  /**
   * Deterministically cancel an active subagent run by `subagentId` and await convergence.
   *
   * @param subagentId - Target subagent identifier.
   * @param reason - Optional cancellation explanation recorded in `turn.aborted`.
   * @returns `true` if a running subagent was found and cancelled, `false` otherwise.
   */
  cancelSubagent(subagentId: string, reason?: string): Promise<boolean> {
    return this.requireActiveRuntime().subagentManager.cancel(subagentId, reason)
  }

  /**
   * List tracked subagent run snapshots, optionally filtered by `parentSessionId`.
   *
   * @param parentSessionId - Optional parent session identifier filter.
   * @returns Frozen list of {@link SubagentRunRecord} snapshots.
   */
  listSubagents(parentSessionId?: string): readonly SubagentRunRecord[] {
    return this.requireActiveRuntime().subagentManager.listRuns(parentSessionId)
  }

  private createActiveRuntime(): ActiveAgentRuntime {
    const logger = this.serviceCtx.logger(AGENT_LOGGER_SCOPE)
    const appender = new EventAppender({
      db: this.serviceCtx.db,
      ctx: this.serviceCtx,
      now: this.now,
    })
    const inbox = createDurableInbox({
      appender,
      db: this.serviceCtx.db,
      logger,
      now: this.now,
    })
    const memory = this.createMemorySubsystems(appender, logger)
    const parsedSkills = SkillsConfigSchema.parse(this.options.skillsConfig ?? {})
    const checkSkillGate = parsedSkills.enforceSkillGate428
      ? checkLoadedSkillsAgainstGate
      : undefined
    const toolsAndMcp = this.createToolsAndMcpSubsystems(
      appender,
      memory.spillStore,
      parsedSkills,
      checkSkillGate,
      logger,
    )
    const subagentManager = this.createSubagentSubsystem({
      appender,
      inbox,
      spillStore: memory.spillStore,
      tokenMeter: memory.tokenMeter,
      compaction: memory.compaction,
      approvalBroker: toolsAndMcp.approvalBroker,
      skillRegistry: toolsAndMcp.skillRegistry,
      toolSearch: toolsAndMcp.toolSearch,
      checkSkillGate,
      logger,
    })
    return { appender, inbox, ...memory, ...toolsAndMcp, subagentManager }
  }

  private createMemorySubsystems(
    appender: EventAppender,
    logger: ReturnType<Context['logger']>,
  ): Pick<
    ActiveAgentRuntime,
    | 'spillStore'
    | 'tokenMeter'
    | 'compaction'
    | 'memoryService'
    | 'memoryExtractor'
    | 'dreamConsolidator'
  > {
    const spillStore = createSpillStore({
      rootDir: resolveDefaultSpillDir(this.options.workspaceRoot, this.options.spillDir),
      thresholdBytes: this.options.spillConfig?.spillThresholdBytes,
      previewChars: this.options.spillConfig?.spillPreviewChars,
      ttlMs: this.options.spillConfig?.ttlMs,
      logger,
      now: this.now,
    })
    const { tokenMeter, compaction } = this.createCompactionSubsystem(appender, logger)
    const memoryService = createMemoryService({
      db: this.serviceCtx.db,
      config: this.options.memoryConfig,
      now: this.now,
    })
    const extractCandidates: MemoryCandidateExtractorFn =
      this.options.memoryCandidateExtractor ??
      ((input) =>
        createLlmMemoryExtractor(this.serviceCtx.llm, this.readLoopConfig().defaultModel)(input))
    const memoryExtractor = createMemoryExtractor({
      appender,
      memoryService,
      extractCandidates,
      cursorStore: createEventBackedCursorStore(appender, { db: this.serviceCtx.db }),
      config: this.options.extractionConfig,
      logger,
    })
    const dreamConsolidator = createDreamConsolidator({
      db: this.serviceCtx.db,
      config: this.options.dreamConfig,
      now: this.now,
    })
    return { spillStore, tokenMeter, compaction, memoryService, memoryExtractor, dreamConsolidator }
  }

  private createCompactionSubsystem(
    appender: EventAppender,
    logger: ReturnType<Context['logger']>,
  ): Pick<ActiveAgentRuntime, 'tokenMeter' | 'compaction'> {
    const tokenMeter = new TokenMeter()
    const parsedCompaction = CompactionConfigSchema.parse(this.options.compactionConfig ?? {})
    const summarize: CompactionSummarizerFn =
      this.options.compactionSummarizer ??
      ((request) => {
        const modelId =
          parsedCompaction.autoCompact.summaryModelId ?? this.readLoopConfig().defaultModel
        return createLlmCompactionSummarizer(this.serviceCtx.llm, modelId)(request)
      })
    const compaction = createCompactionEngine({
      appender,
      tokenMeter,
      summarize,
      config: parsedCompaction,
      logger,
      now: this.now,
    })
    return { tokenMeter, compaction }
  }

  private createToolsAndMcpSubsystems(
    appender: EventAppender,
    spillStore: SpillStore,
    parsedSkills: SkillsConfig,
    checkSkillGate: SkillGateValidator | undefined,
    logger: ReturnType<Context['logger']>,
  ): Pick<
    ActiveAgentRuntime,
    'approvalBroker' | 'skillRegistry' | 'mcpManager' | 'toolSearch' | 'pipeline'
  > {
    const loopConfig = this.readLoopConfig()
    const globalAgent = this.serviceCtx.config.getSnapshot().data.agent
    const approvalBroker = createApprovalBroker({
      db: this.serviceCtx.db,
      ctx: this.serviceCtx,
      approvalTimeoutMs: this.options.approvalTimeoutMs ?? globalAgent.approvalTimeoutMs,
      approvalSweepIntervalMs: this.options.approvalSweepIntervalMs,
      allowSelfApproval: () =>
        this.options.allowSelfApproval ??
        this.serviceCtx.config.getSnapshot().data.agent.toolsSecurity?.allowSelfApproval ??
        true,
      redactor: this.options.redactor,
      now: this.now,
    })
    const skillRegistry = new SkillRegistry({
      workspaceRoot: this.options.workspaceRoot,
      roots: this.options.skillRoots ?? parsedSkills.roots,
      indexTokenBudget: parsedSkills.indexTokenBudget,
      logger,
    })
    const mcpManager = this.createMcpSubsystem(logger)
    const toolSearch = createToolSearch({
      registry: this.toolRegistry,
      ...this.options.toolSearch,
    })
    const pipeline = createFiveGateToolPipeline(this.serviceCtx, this.toolRegistry, {
      approvalBroker,
      defaultToolTimeoutMs: loopConfig.defaultToolTimeoutMs,
      maxParallelToolsPerStep: loopConfig.maxParallelToolsPerStep,
      sandboxMode: this.options.sandboxMode,
      sandboxPolicy: this.options.sandboxPolicy,
      sandboxBackend: this.options.sandboxBackend,
      workspaceRoot: this.options.workspaceRoot,
      isAutoApproveLowRiskReadOnly: this.options.isAutoApproveLowRiskReadOnly,
      checkSkillGate,
      redactor: this.options.redactor,
      spillToolOutput: (context) => spillOversizedToolResult(spillStore, context),
    })
    approvalBroker.setDefaultEditedArgsValidator((request) =>
      this.validateStandaloneEditedArgs(appender, pipeline, request),
    )
    return { approvalBroker, skillRegistry, mcpManager, toolSearch, pipeline }
  }

  private createSubagentSubsystem(deps: SubagentSubsystemDeps): SubagentManager {
    const defaultBackend =
      this.options.subagentDefaultBackend ?? this.createDefaultSubagentBackend(deps)
    return createSubagentManager({
      ctx: this.serviceCtx,
      llm: this.serviceCtx.llm,
      appender: deps.appender,
      inbox: deps.inbox,
      toolRegistry: this.toolRegistry,
      approvalBroker: deps.approvalBroker,
      promptComposer: this.composer,
      config: this.options.subagentsConfig,
      profileRoots: this.options.subagentProfileRoots,
      defaultBackend,
      backends: this.options.subagentBackends,
      loopConfig: this.readLoopConfig(),
      sandboxMode: this.options.sandboxPolicy?.mode ?? this.options.sandboxMode,
      workspaceRoot: this.options.sandboxPolicy?.workspaceRoot ?? this.options.workspaceRoot,
      isAutoApproveLowRiskReadOnly: this.options.isAutoApproveLowRiskReadOnly,
      defaultContextWindow: this.options.defaultContextWindow,
      resolveParentAllowedTools: (parentSessionId) =>
        this.resolveParentAllowedToolsForSession(deps.toolSearch, parentSessionId),
      onApprovalMirrored: this.options.onSubagentApprovalMirrored,
      onApprovalResolvedMirrored: this.options.onSubagentApprovalResolvedMirrored,
      logger: deps.logger,
      now: this.now,
    })
  }

  private createDefaultSubagentBackend(deps: SubagentSubsystemDeps): AgentExecutionBackend {
    return createInProcessAgentBackend({
      ctx: this.serviceCtx,
      llm: this.serviceCtx.llm,
      appender: deps.appender,
      inbox: deps.inbox,
      toolRegistry: this.toolRegistry,
      approvalBroker: deps.approvalBroker,
      promptComposer: this.composer,
      loopConfig: this.readLoopConfig(),
      sandboxMode: this.options.sandboxMode,
      sandboxPolicy: this.options.sandboxPolicy,
      sandboxBackend: this.options.sandboxBackend,
      workspaceRoot: this.options.workspaceRoot,
      isAutoApproveLowRiskReadOnly: this.options.isAutoApproveLowRiskReadOnly,
      checkSkillGate: deps.checkSkillGate,
      skillRegistry: deps.skillRegistry,
      spillToolOutput: (context) => spillOversizedToolResult(deps.spillStore, context),
      compaction: deps.compaction,
      tokenMeter: deps.tokenMeter,
      defaultContextWindow: this.options.defaultContextWindow,
      now: this.now,
    })
  }

  private resolveParentAllowedToolsForSession(
    toolSearch: ToolSearch,
    parentSessionId: string,
  ): readonly string[] {
    const visibleToolNames = toolSearch
      .getVisibleDefinitions(parentSessionId)
      .map((def) => def.name)
    const fusionAllowedTools = extractStringListMetadata(
      this.activeTurnsBySession.get(parentSessionId)?.metadata,
      FUSION_ALLOWED_TOOLS_METADATA_KEY,
    )
    if (fusionAllowedTools === undefined) {
      return visibleToolNames
    }
    const fusionAllowedSet = new Set(fusionAllowedTools)
    return visibleToolNames.filter((toolName) => fusionAllowedSet.has(toolName))
  }

  private createMcpSubsystem(logger: ReturnType<Context['logger']>): McpManager {
    return new McpManager({
      config: {
        servers: this.options.mcpConfig?.servers ?? [],
        callTimeoutMs: this.options.mcpConfig?.callTimeoutMs,
        maxReconnectAttempts: this.options.mcpConfig?.maxReconnectAttempts,
      },
      toolRegistry: this.toolRegistry,
      logger,
      transportFactory: this.options.mcpTransportFactory,
      resolveHeaders: this.options.mcpResolveHeaders,
      isInActiveTurn: () => this.activeTurnsBySession.size > 0,
    })
  }

  private async startRuntimeSubsystems(
    runtime: ActiveAgentRuntime,
  ): Promise<StartedSubsystemsHandle> {
    const logger = this.serviceCtx.logger(AGENT_LOGGER_SCOPE)
    await runtime.skillRegistry.reload()
    await runtime.subagentManager.reloadProfiles()
    await runtime.mcpManager.start()

    const builtinToolDisposables: Disposable[] = [
      this.toolRegistry.register(runtime.toolSearch.createToolEntry(), this.serviceCtx, {
        namespaceGrant: BUILTIN_TOOL_SEARCH_GRANT,
      }),
      this.toolRegistry.register(
        createSkillReadTool(runtime.skillRegistry, {
          onSkillLoaded: (info) => recordSkillLoadedAudit(runtime.appender, info, logger, this.now),
        }),
        this.serviceCtx,
        { namespaceGrant: BUILTIN_SKILL_GRANT },
      ),
    ]
    if (runtime.subagentManager.config.isEnabled) {
      for (const tool of runtime.subagentManager.createTools()) {
        builtinToolDisposables.push(
          this.toolRegistry.register(tool, this.serviceCtx, {
            namespaceGrant: BUILTIN_SUBAGENT_GRANT,
          }),
        )
      }
    }
    const stopApprovalSweeper = runtime.approvalBroker.startExpirySweeper()
    const maintenance = this.startMemoryAndSpillMaintenance(runtime, logger)
    const stopIdentityMergeHook = this.serviceCtx.on('identity/users-merged', (event) =>
      this.handleIdentityUsersMerged(event),
    )
    const stopContextContributorsHook = this.serviceCtx.on(
      AgentEventName.PRE_STEP,
      async (stepCtx, next) => {
        await this.applyContextContributors(stepCtx, logger)
        return next()
      },
    )
    return {
      stopApprovalSweeper,
      stopTurnEndMemoryHook: maintenance.stopTurnEndMemoryHook,
      stopIdentityMergeHook: () => {
        stopContextContributorsHook()
        stopIdentityMergeHook()
      },
      stopMaintenanceTimers: maintenance.stopMaintenanceTimers,
      builtinToolDisposables: Object.freeze(builtinToolDisposables),
    }
  }

  private async applyContextContributors(
    stepCtx: AgentStepContext,
    logger: ReturnType<Context['logger']>,
  ): Promise<void> {
    if (this.contextContributors.size === 0) return
    const ordered = [...this.contextContributors.values()].sort(
      (left, right) =>
        (left.priority ?? DEFAULT_CONTEXT_CONTRIBUTOR_PRIORITY) -
        (right.priority ?? DEFAULT_CONTEXT_CONTRIBUTOR_PRIORITY),
    )
    for (const contributor of ordered) {
      if (stepCtx.signal.aborted) return
      try {
        const result = await contributor.contribute(stepCtx)
        if (typeof result === 'string' && result.trim().length > 0) {
          stepCtx.systemSections.push(result)
        } else if (Array.isArray(result)) {
          for (const section of result) {
            if (typeof section === 'string' && section.trim().length > 0) {
              stepCtx.systemSections.push(section)
            }
          }
        }
      } catch (error: unknown) {
        logger.warn(
          { err: error, contributorId: contributor.id, sessionId: stepCtx.sessionId },
          'agent context contributor failed',
        )
      }
    }
  }

  private async handleIdentityUsersMerged(event: IdentityUsersMergedEvent): Promise<void> {
    if (event.mergedPairs.length === 0) return
    const now = this.now()
    let migratedSessions = 0
    let migratedMemories = 0

    await this.serviceCtx.db.transaction(async (trx) => {
      for (const pair of event.mergedPairs) {
        if (pair.fromUserId === pair.toUserId) continue
        const sessionUpdate = await trx
          .updateTable('agent_sessions')
          .set({ owner_user_id: pair.toUserId, updated_at: now })
          .where('owner_user_id', '=', pair.fromUserId)
          .executeTakeFirst()
        migratedSessions += Number(sessionUpdate.numUpdatedRows)

        const memoryUpdate = await trx
          .updateTable('agent_memories')
          .set({ namespace_id: pair.toUserId, updated_at: now })
          .where('namespace_type', '=', MemoryNamespaceType.USER)
          .where('namespace_id', '=', pair.fromUserId)
          .executeTakeFirst()
        migratedMemories += Number(memoryUpdate.numUpdatedRows)
      }
    })

    if (migratedSessions > 0 || migratedMemories > 0) {
      this.serviceCtx.logger(AGENT_LOGGER_SCOPE).info(
        {
          fromPlatform: event.fromPlatform,
          toPlatform: event.toPlatform,
          pairCount: event.mergedPairs.length,
          migratedSessions,
          migratedMemories,
        },
        'rebound agent sessions and user memories after identity merge',
      )
    }
  }

  private async stopRuntimeSubsystems(
    runtime: ActiveAgentRuntime,
    started: StartedSubsystemsHandle,
  ): Promise<void> {
    started.stopIdentityMergeHook()
    started.stopTurnEndMemoryHook()
    started.stopMaintenanceTimers()
    started.stopApprovalSweeper()
    for (const disposeTool of [...started.builtinToolDisposables].reverse()) {
      disposeTool()
    }
    const graceMs = this.readLoopConfig().shutdownGraceMs
    await runtime.mcpManager.shutdownAll({ graceMs })
    await runtime.memoryExtractor.abortAndDrain(graceMs)
    await waitWithGraceTimeout([...this.activeMaintenanceTasks], graceMs)
    await this.options.sandboxBackend?.killAllActiveProcesses?.(graceMs)
  }

  private startMemoryAndSpillMaintenance(
    runtime: ActiveAgentRuntime,
    logger: ReturnType<Context['logger']>,
  ): {
    readonly stopTurnEndMemoryHook: Disposable
    readonly stopMaintenanceTimers: Disposable
  } {
    const stopTurnEndMemoryHook = this.serviceCtx.on(AgentEventName.TURN_END, (event) =>
      this.handleCompletedTurnMemoryMaintenance(runtime, event, logger),
    )
    const dreamIntervalMs = normalizeMaintenanceIntervalMs(
      this.options.dreamSweepIntervalMs,
      DEFAULT_DREAM_SWEEP_INTERVAL_MS,
    )
    const spillIntervalMs = normalizeMaintenanceIntervalMs(
      this.options.spillCleanupIntervalMs,
      DEFAULT_SPILL_CLEANUP_INTERVAL_MS,
    )
    const stopDreamTimer = startUnrefIntervalTask(
      dreamIntervalMs,
      () => this.runScheduledDreamSweep(runtime, logger),
      (task) => this.trackMaintenanceTask(task),
    )
    const stopSpillTimer = startUnrefIntervalTask(
      spillIntervalMs,
      () => this.runScheduledSpillCleanup(runtime, logger),
      (task) => this.trackMaintenanceTask(task),
    )
    return {
      stopTurnEndMemoryHook,
      stopMaintenanceTimers: () => {
        stopDreamTimer()
        stopSpillTimer()
      },
    }
  }

  private trackMaintenanceTask(task: Promise<void>): void {
    const tracked = task.finally(() => {
      this.activeMaintenanceTasks.delete(tracked)
    })
    this.activeMaintenanceTasks.add(tracked)
  }

  private async handleCompletedTurnMemoryMaintenance(
    runtime: ActiveAgentRuntime,
    event: AgentTurnEndEvent,
    logger: ReturnType<Context['logger']>,
  ): Promise<void> {
    if (
      event.outcome.finalPhase !== TurnPhase.COMPLETED ||
      this.activeRuntime !== runtime ||
      runtime.appender.isClosed ||
      runtime.memoryExtractor.isClosed
    ) {
      return
    }
    const activeTurn = this.activeTurnsById.get(event.turnId)
    try {
      const session = await runtime.appender.getSession(event.sessionId)
      if (!session || session.parentSessionId !== null || runtime.memoryExtractor.isClosed) {
        return
      }
      const extractionCtx = buildExtractionContextFromSession(session, activeTurn)
      runtime.memoryExtractor.schedule(extractionCtx)
      await this.runDreamCheckForSession(runtime, extractionCtx, logger)
    } catch (error: unknown) {
      logger.warn(
        { err: error, sessionId: event.sessionId, turnId: event.turnId },
        'post-turn memory extraction or dream trigger check failed',
      )
    }
  }

  private async runDreamCheckForSession(
    runtime: ActiveAgentRuntime,
    context: ExtractionSessionContext,
    logger: ReturnType<Context['logger']>,
  ): Promise<void> {
    for (const namespace of collectSessionMemoryNamespaces(context)) {
      if (this.activeRuntime !== runtime || runtime.appender.isClosed) return
      const shouldTrigger = await runtime.dreamConsolidator.shouldTriggerForNamespace(namespace)
      if (!shouldTrigger) continue
      const task = runtime.dreamConsolidator.runForNamespace(namespace).then(
        () => undefined,
        (error: unknown) => {
          logger.warn(
            { err: error, namespaceType: namespace.type, namespaceId: namespace.id },
            'post-turn dream consolidation failed',
          )
        },
      )
      this.trackMaintenanceTask(task)
    }
  }

  private async runScheduledDreamSweep(
    runtime: ActiveAgentRuntime,
    logger: ReturnType<Context['logger']>,
  ): Promise<void> {
    if (this.activeRuntime !== runtime || runtime.appender.isClosed) return
    try {
      await runtime.dreamConsolidator.runDream()
    } catch (error: unknown) {
      logger.warn({ err: error }, 'periodic dream consolidation sweep failed')
    }
  }

  private async runScheduledSpillCleanup(
    runtime: ActiveAgentRuntime,
    logger: ReturnType<Context['logger']>,
  ): Promise<void> {
    if (this.activeRuntime !== runtime || runtime.appender.isClosed) return
    try {
      const activeSpillIds = await this.collectActiveTurnSpillIds(runtime)
      await runtime.spillStore.cleanupExpired({ activeSpillIds })
    } catch (error: unknown) {
      logger.warn({ err: error }, 'periodic spill TTL cleanup failed')
    }
  }

  private async collectActiveTurnSpillIds(
    runtime: ActiveAgentRuntime,
  ): Promise<ReadonlySet<string>> {
    const activeSessionIds = new Set<string>(this.activeTurnsBySession.keys())
    for (const run of runtime.subagentManager.listRuns()) {
      if (run.status === SubagentRunStatus.RUNNING) {
        activeSessionIds.add(run.subagentSessionId)
      }
    }
    const activeSpillIds = new Set<string>()
    for (const sessionId of activeSessionIds) {
      if (runtime.appender.isClosed) break
      const events = await runtime.appender.loadEventsFromLatestReplace(sessionId)
      extractSpillIdsFromEvents(events, activeSpillIds)
    }
    return activeSpillIds
  }

  private async admitTurnSubmission(input: SubmitTurnInput): Promise<TurnHandle> {
    const session = await this.requireMutableSession(input.sessionId)
    if (input.signal?.aborted) {
      throw createAbortReasonError(extractSignalAbortReason(input.signal))
    }

    const activeTurn = this.activeTurnsBySession.get(input.sessionId)
    if (activeTurn) {
      return this.enqueueWhileSessionBusy(input, activeTurn)
    }

    const runtime = this.requireActiveRuntime()
    if (await this.isSessionAwaitingRehydratedApproval(runtime, session)) {
      return this.enqueueWhileAwaitingRehydratedApproval(input)
    }

    const loopConfig = this.readLoopConfig()
    if (this.activeTurnsBySession.size >= loopConfig.maxConcurrentTurns) {
      return this.enqueueForConcurrencyLimit(input, loopConfig)
    }

    return this.launchTurn({
      session,
      turnId: generateUuidV7(this.now()),
      content: input.content,
      principal: input.principal,
      modelId: input.modelId ?? session.modelId,
      systemSections: input.systemSections,
      metadata: input.metadata,
      externalSignal: input.signal,
    })
  }

  private async requireMutableSession(sessionId: string): Promise<AgentSessionRecord> {
    const { appender } = this.requireActiveRuntime()
    const session = await appender.getSession(sessionId)
    if (!session) {
      throw new ElysiaError({
        code: SessionErrorCode.SESSION_NOT_FOUND,
        domain: ErrorDomain.AGENT,
        message: `Agent session "${sessionId}" does not exist`,
        httpStatus: HTTP_STATUS_NOT_FOUND,
        retryable: false,
        details: { sessionId },
      })
    }
    if (session.status === AgentSessionStatus.ARCHIVED || this.archivingSessions.has(sessionId)) {
      throw new ElysiaError({
        code: AgentErrorCode.SESSION_ARCHIVED,
        domain: ErrorDomain.AGENT,
        message: `Agent session "${sessionId}" is archived and cannot accept new turns`,
        httpStatus: HTTP_STATUS_CONFLICT,
        retryable: false,
        details: { sessionId },
      })
    }
    return session
  }

  private async enqueueWhileSessionBusy(
    input: SubmitTurnInput,
    activeTurn: ActiveTurnEntry,
  ): Promise<TurnHandle> {
    const requestedMode = input.inboxMode ?? InboxMode.FOLLOWUP
    if (requestedMode === InboxMode.FOLLOWUP) {
      this.assertPerSessionQueueCapacity(input.sessionId, this.readLoopConfig())
    }
    const { inbox } = this.requireActiveRuntime()
    const enqueued = await inbox.enqueue({
      sessionId: input.sessionId,
      content: input.content,
      principal: input.principal,
      requestedMode,
      activeTurnPrincipal: activeTurn.principal,
      turnId: activeTurn.turnId,
      modelId: input.modelId,
      systemSections: input.systemSections,
      metadata: input.metadata,
    })

    if (enqueued.item.mode === InboxMode.STEER) {
      return Object.freeze({
        turnId: activeTurn.turnId,
        sessionId: input.sessionId,
        queued: true,
        inboxMode: InboxMode.STEER,
        done: activeTurn.done,
        cancel: async (reason?: string) => {
          await this.cancelTurn(activeTurn.turnId, reason)
        },
      })
    }

    return this.registerFollowupWaiterHandle(input.sessionId, enqueued.item, input.signal)
  }

  private async isSessionAwaitingRehydratedApproval(
    runtime: ActiveAgentRuntime,
    session: AgentSessionRecord,
  ): Promise<boolean> {
    if (session.status === AgentSessionStatus.WAITING_APPROVAL) return true
    return this.hasRemainingPendingApprovals(runtime, session.id)
  }

  private async enqueueWhileAwaitingRehydratedApproval(
    input: SubmitTurnInput,
  ): Promise<TurnHandle> {
    this.assertPerSessionQueueCapacity(input.sessionId, this.readLoopConfig())
    const { inbox } = this.requireActiveRuntime()
    const enqueued = await inbox.enqueue({
      sessionId: input.sessionId,
      content: input.content,
      principal: input.principal,
      requestedMode: InboxMode.FOLLOWUP,
      activeTurnPrincipal: null,
      modelId: input.modelId,
      systemSections: input.systemSections,
      metadata: input.metadata,
    })
    return this.registerFollowupWaiterHandle(input.sessionId, enqueued.item, input.signal)
  }

  private async enqueueForConcurrencyLimit(
    input: SubmitTurnInput,
    loopConfig: AgentLoopConfig,
  ): Promise<TurnHandle> {
    this.assertPerSessionQueueCapacity(input.sessionId, loopConfig)
    // Reserve the waiting slot synchronously BEFORE awaiting inbox persistence to prevent
    // concurrent cross-session Promise.all admissions from overshooting maxQueuedSessions.
    const didReserveSlot = this.reserveWaitingSessionSlot(
      input.sessionId,
      loopConfig.maxConcurrentTurns,
      loopConfig.maxQueuedSessions,
    )

    try {
      const { inbox } = this.requireActiveRuntime()
      const enqueued = await inbox.enqueue({
        sessionId: input.sessionId,
        content: input.content,
        principal: input.principal,
        requestedMode: InboxMode.FOLLOWUP,
        activeTurnPrincipal: null,
        modelId: input.modelId,
        systemSections: input.systemSections,
        metadata: input.metadata,
      })
      return this.registerFollowupWaiterHandle(input.sessionId, enqueued.item, input.signal)
    } catch (error: unknown) {
      if (didReserveSlot) {
        this.pruneWaitingSessionIfEmpty(input.sessionId)
      }
      throw error
    }
  }

  private reserveWaitingSessionSlot(
    sessionId: string,
    maxConcurrentTurns: number,
    maxQueuedSessions: number,
  ): boolean {
    if (this.waitingSessionQueue.includes(sessionId)) {
      return false
    }
    if (this.waitingSessionQueue.length >= maxQueuedSessions) {
      throw new ElysiaError({
        code: AgentErrorCode.CONCURRENCY_LIMIT,
        domain: ErrorDomain.AGENT,
        message: `Global Agent concurrency and queue limit reached (${String(maxConcurrentTurns)} active, ${String(maxQueuedSessions)} queued)`,
        httpStatus: HTTP_STATUS_TOO_MANY_REQUESTS,
        retryable: true,
      })
    }
    this.waitingSessionQueue.push(sessionId)
    return true
  }

  private pruneWaitingSessionIfEmpty(sessionId: string): void {
    for (const waiter of this.followupWaiters.values()) {
      if (waiter.sessionId === sessionId && !waiter.isCancelled) {
        return
      }
    }
    const index = this.waitingSessionQueue.indexOf(sessionId)
    if (index >= 0) {
      this.waitingSessionQueue.splice(index, 1)
    }
  }

  private registerFollowupWaiterHandle(
    sessionId: string,
    item: PendingInboxItem,
    externalSignal?: AbortSignal,
  ): TurnHandle {
    let resolveOutcome!: (outcome: TurnOutcome) => void
    const promise = new Promise<TurnOutcome>((resolve) => {
      resolveOutcome = resolve
    })
    const onExternalAbort = (): void => {
      if (!externalSignal) return
      void this.cancelTurn(item.inboxId, extractSignalAbortReason(externalSignal))
    }
    const detachSignalListener = (): void => {
      externalSignal?.removeEventListener(ABORT_EVENT_NAME, onExternalAbort)
    }
    const waiter: FollowupWaiter = {
      inboxId: item.inboxId,
      sessionId,
      promise,
      resolve: resolveOutcome,
      externalSignal,
      detachSignalListener,
      isCancelled: false,
    }
    this.followupWaiters.set(item.inboxId, waiter)

    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort()
      } else {
        externalSignal.addEventListener(ABORT_EVENT_NAME, onExternalAbort, { once: true })
      }
    }

    return Object.freeze({
      turnId: item.inboxId,
      sessionId,
      queued: true,
      inboxMode: InboxMode.FOLLOWUP,
      done: promise,
      cancel: async (reason?: string) => {
        await this.cancelTurn(item.inboxId, reason)
      },
    })
  }

  private launchTurn(params: {
    readonly session: AgentSessionRecord
    readonly turnId: string
    readonly content: SubmitTurnInput['content']
    readonly principal: PrincipalRef
    readonly modelId: string
    readonly systemSections?: readonly string[]
    readonly metadata?: Readonly<Record<string, unknown>>
    readonly externalSignal?: AbortSignal
    readonly waiter?: FollowupWaiter
  }): TurnHandle {
    const abortController = new AbortController()
    const combinedSignal = params.externalSignal
      ? AbortSignal.any([abortController.signal, params.externalSignal])
      : abortController.signal
    const { activeEntry, resolveDone } = this.registerActiveTurn(params, abortController)
    const machine = this.createTurnMachine(params, combinedSignal, activeEntry)

    void machine.run().then(async (outcome) => {
      this.activeTurnsBySession.delete(params.session.id)
      this.activeTurnsById.delete(params.turnId)
      if (this.activeTurnsBySession.size === 0 && this.activeRuntime !== null) {
        await this.activeRuntime.mcpManager.notifyTurnBoundary().catch(() => {})
      }
      resolveDone(outcome)
      params.waiter?.resolve(outcome)
      this.scheduleFollowupDrain(params.session.id)
    })

    return Object.freeze({
      turnId: params.turnId,
      sessionId: params.session.id,
      queued: false,
      inboxMode: null,
      done: activeEntry.done,
      cancel: async (reason?: string) => {
        await this.cancelTurn(params.turnId, reason)
      },
    })
  }

  private registerActiveTurn(
    params: {
      readonly session: AgentSessionRecord
      readonly turnId: string
      readonly principal: PrincipalRef
      readonly metadata?: Readonly<Record<string, unknown>>
    },
    abortController: AbortController,
  ): {
    readonly activeEntry: ActiveTurnEntry
    readonly resolveDone: (outcome: TurnOutcome) => void
  } {
    let resolveDone!: (outcome: TurnOutcome) => void
    const done = new Promise<TurnOutcome>((resolve) => {
      resolveDone = resolve
    })
    const activeEntry: ActiveTurnEntry = {
      turnId: params.turnId,
      sessionId: params.session.id,
      principal: params.principal,
      metadata: params.metadata,
      startedAt: this.now(),
      abortController,
      done,
      phase: TurnPhase.PROCESSING_INPUT,
      stepCount: 0,
    }
    this.activeTurnsBySession.set(params.session.id, activeEntry)
    this.activeTurnsById.set(params.turnId, activeEntry)
    return { activeEntry, resolveDone }
  }

  private createTurnMachine(
    params: {
      readonly session: AgentSessionRecord
      readonly turnId: string
      readonly content: SubmitTurnInput['content']
      readonly principal: PrincipalRef
      readonly modelId: string
      readonly systemSections?: readonly string[]
      readonly metadata?: Readonly<Record<string, unknown>>
    },
    signal: AbortSignal,
    activeEntry: ActiveTurnEntry,
  ): TurnMachine {
    const runtime = this.requireActiveRuntime()
    const machine = new TurnMachine({
      ctx: this.serviceCtx,
      llm: this.serviceCtx.llm,
      appender: runtime.appender,
      inbox: runtime.inbox,
      registry: this.toolRegistry,
      pipeline: runtime.pipeline,
      promptComposer: this.composer,
      config: this.readLoopConfig(),
      toolSearch: runtime.toolSearch,
      compaction: runtime.compaction,
      tokenMeter: runtime.tokenMeter,
      skillRegistry: runtime.skillRegistry,
      mcpManager: runtime.mcpManager,
      defaultContextWindow: this.options.defaultContextWindow,
      sessionId: params.session.id,
      turnId: params.turnId,
      modelId: params.modelId,
      initialContent: params.content,
      principal: params.principal,
      signal,
      systemSections: params.systemSections,
      metadata: params.metadata,
      onPhaseChange: (phase) => {
        activeEntry.phase = phase
        activeEntry.stepCount = machine.executedSteps
      },
      now: this.now,
    })
    return machine
  }

  private scheduleFollowupDrain(finishedSessionId: string): void {
    if (!this.isAcceptingTurns) return
    const task = this.drainAfterTurnCompletion(finishedSessionId).finally(() => {
      this.pendingDispatchTasks.delete(task)
    })
    this.pendingDispatchTasks.add(task)
  }

  private async drainAfterTurnCompletion(finishedSessionId: string): Promise<void> {
    try {
      await this.sessionAdmissionLocks.runExclusive(finishedSessionId, () =>
        this.tryLaunchNextFollowup(finishedSessionId),
      )
      await this.drainWaitingSessionQueue()
    } catch (error: unknown) {
      this.serviceCtx
        .logger(AGENT_LOGGER_SCOPE)
        .error(
          { err: error, sessionId: finishedSessionId },
          'failed to drain DurableInbox followup',
        )
    }
  }

  private async drainWaitingSessionQueue(): Promise<void> {
    const loopConfig = this.readLoopConfig()
    while (
      this.isAcceptingTurns &&
      this.waitingSessionQueue.length > 0 &&
      this.activeTurnsBySession.size < loopConfig.maxConcurrentTurns
    ) {
      const nextSessionId = this.waitingSessionQueue.shift()
      if (!nextSessionId) break
      await this.sessionAdmissionLocks.runExclusive(nextSessionId, () =>
        this.tryLaunchNextFollowup(nextSessionId),
      )
    }
  }

  private async tryLaunchNextFollowup(sessionId: string): Promise<TurnHandle | null> {
    if (!this.canStartTurnForSession(sessionId)) {
      return null
    }

    const runtime = this.activeRuntime
    if (!runtime || runtime.appender.isClosed) return null
    const session = await runtime.appender.getSession(sessionId)
    if (!session || session.status === AgentSessionStatus.ARCHIVED) return null
    if (await this.isSessionAwaitingRehydratedApproval(runtime, session)) return null

    return this.dequeueAndLaunchQueuedTurn(session, runtime.inbox)
  }

  private canStartTurnForSession(sessionId: string): boolean {
    if (
      !this.isAcceptingTurns ||
      this.archivingSessions.has(sessionId) ||
      this.activeTurnsBySession.has(sessionId)
    ) {
      return false
    }
    if (this.activeTurnsBySession.size >= this.readLoopConfig().maxConcurrentTurns) {
      if (!this.waitingSessionQueue.includes(sessionId)) {
        this.waitingSessionQueue.push(sessionId)
      }
      return false
    }
    return true
  }

  private async dequeueAndLaunchQueuedTurn(
    session: AgentSessionRecord,
    inbox: DurableInbox,
  ): Promise<TurnHandle | null> {
    while (this.isAcceptingTurns && !this.archivingSessions.has(session.id)) {
      const item = await inbox.dequeueNextAny(session.id, {})
      if (!item) {
        this.pruneWaitingSessionIfEmpty(session.id)
        return null
      }

      const waiter = this.claimFollowupWaiter(item.inboxId)
      this.pruneWaitingSessionIfEmpty(session.id)
      if (waiter && (waiter.isCancelled || waiter.externalSignal?.aborted)) {
        continue
      }

      return this.launchTurn({
        session,
        turnId: item.inboxId,
        content: item.content,
        principal: item.principal,
        modelId: item.modelId ?? session.modelId,
        systemSections: item.systemSections,
        metadata: item.metadata,
        externalSignal: waiter?.externalSignal,
        waiter,
      })
    }
    return null
  }

  private claimFollowupWaiter(inboxId: string): FollowupWaiter | undefined {
    const waiter = this.followupWaiters.get(inboxId)
    if (!waiter) return undefined
    waiter.detachSignalListener()
    this.followupWaiters.delete(inboxId)
    return waiter
  }

  private async finalizeCancelledWaiterLocked(
    waiter: FollowupWaiter,
    reason: string,
  ): Promise<void> {
    waiter.isCancelled = true
    waiter.detachSignalListener()
    this.followupWaiters.delete(waiter.inboxId)
    if (this.activeRuntime && !this.activeRuntime.appender.isClosed) {
      await this.activeRuntime.inbox.cancelPending(waiter.sessionId, waiter.inboxId)
    }
    this.pruneWaitingSessionIfEmpty(waiter.sessionId)
    waiter.resolve(createCancelledOutcome(waiter.sessionId, waiter.inboxId, reason))
  }

  private async cancelSessionQueuedWaitersLocked(
    sessionId: string,
    reason: string,
  ): Promise<number> {
    const sessionWaiters = [...this.followupWaiters.values()].filter(
      (waiter) => waiter.sessionId === sessionId && !waiter.isCancelled,
    )
    for (const waiter of sessionWaiters) {
      await this.finalizeCancelledWaiterLocked(waiter, reason)
    }
    this.pruneWaitingSessionIfEmpty(sessionId)
    return sessionWaiters.length
  }

  private async rehydratePendingApprovals(
    runtime: ActiveAgentRuntime,
    pendingApprovalIds: readonly string[],
  ): Promise<void> {
    for (const approvalId of pendingApprovalIds) {
      const result = await runtime.approvalBroker.rehydratePendingApproval(
        approvalId,
        (resolution, ticket) => this.trackRehydratedApprovalExecution(runtime, ticket, resolution),
        {
          shouldReemitRequest: true,
          shouldPreservePendingOnAbort: true,
        },
      )
      if (result.settled === null) continue
      this.trackRehydratedApprovalSettlement(approvalId, result.settled)
      if (!result.isRehydrated) {
        await result.settled
      }
    }
  }

  private trackRehydratedApprovalSettlement(approvalId: string, settled: Promise<void>): void {
    const tracked = settled.finally(() => {
      if (this.rehydratedApprovalSettledById.get(approvalId) === tracked) {
        this.rehydratedApprovalSettledById.delete(approvalId)
      }
    })
    this.rehydratedApprovalSettledById.set(approvalId, tracked)
  }

  private trackRehydratedApprovalExecution(
    runtime: ActiveAgentRuntime,
    ticket: PendingApprovalView,
    resolution: ApprovalWaitResult,
  ): Promise<void> {
    const task = this.sessionAdmissionLocks
      .runExclusive(ticket.sessionId, () =>
        this.handleRehydratedApprovalResolved(runtime, ticket, resolution),
      )
      .catch((error: unknown) => {
        this.serviceCtx
          .logger(AGENT_LOGGER_SCOPE)
          .error(
            { err: error, approvalId: ticket.id, sessionId: ticket.sessionId },
            'failed to settle rehydrated approval',
          )
      })
      .finally(() => {
        this.activeRehydratedExecutionTasks.delete(task)
      })
    this.activeRehydratedExecutionTasks.add(task)
    return task
  }

  private async handleRehydratedApprovalResolved(
    runtime: ActiveAgentRuntime,
    ticket: PendingApprovalView,
    resolution: ApprovalWaitResult,
  ): Promise<void> {
    if (runtime.appender.isClosed || this.rehydrationAbortController.signal.aborted) {
      return
    }
    const session = await runtime.appender.getSession(ticket.sessionId)
    if (!session || session.status === AgentSessionStatus.ARCHIVED) {
      return
    }

    const activeEvents = await runtime.appender.loadEventsFromLatestReplace(ticket.sessionId)
    const origin = extractRecoveredApprovalOriginContext(activeEvents, {
      turnId: ticket.turnId,
      toolCallId: ticket.toolCallId,
      requestedByUserId: ticket.requestedByUserId,
      fallbackArgs: ticket.normalizedArgs,
    })

    if (resolution.status === ApprovalStatus.APPROVED) {
      await this.executeAndPersistApprovedRehydration(
        runtime,
        ticket,
        resolution,
        activeEvents,
        origin,
      )
      return
    }
    await this.persistRejectedOrExpiredRehydration(runtime, ticket, resolution, origin)
  }

  private async executeAndPersistApprovedRehydration(
    runtime: ActiveAgentRuntime,
    ticket: PendingApprovalView,
    resolution: ApprovalWaitResult,
    activeEvents: readonly AgentEventRecord[],
    origin: RecoveredApprovalOriginContext,
  ): Promise<void> {
    const eventsToAppend = await this.collectApprovedRehydrationEvents(
      runtime,
      ticket,
      resolution,
      activeEvents,
      origin,
    )
    if (eventsToAppend === null) return

    const hasRemainingPending = await this.hasRemainingPendingApprovals(runtime, ticket.sessionId)
    if (!hasRemainingPending) {
      eventsToAppend.push(
        buildRehydratedApprovalCompletedEvent({
          sessionId: ticket.sessionId,
          turnId: ticket.turnId,
          approvalId: ticket.id,
          toolCallId: ticket.toolCallId,
          createdAt: this.now(),
        }),
      )
    }
    await runtime.appender.appendBatchInSession(ticket.sessionId, eventsToAppend, {
      nextSessionStatus: hasRemainingPending
        ? AgentSessionStatus.WAITING_APPROVAL
        : AgentSessionStatus.IDLE,
    })
    if (!hasRemainingPending) {
      this.scheduleFollowupDrain(ticket.sessionId)
    }
  }

  private async collectApprovedRehydrationEvents(
    runtime: ActiveAgentRuntime,
    ticket: PendingApprovalView,
    resolution: ApprovalWaitResult,
    activeEvents: readonly AgentEventRecord[],
    origin: RecoveredApprovalOriginContext,
  ): Promise<AppendEventInput[] | null> {
    if (origin.hasExistingToolResult) return []
    const stepId = origin.stepId ?? generateUuidV7(this.now())
    const toolResult = await this.executeRecoveredApprovedTool(
      runtime,
      ticket,
      resolution,
      activeEvents,
      origin,
      stepId,
    )
    if (toolResult === null) return null
    return [
      buildRecoveredToolResultEvent({
        sessionId: ticket.sessionId,
        turnId: ticket.turnId,
        stepId,
        toolCallId: ticket.toolCallId,
        toolName: ticket.toolName,
        result: toolResult,
        createdAt: this.now(),
      }),
    ]
  }

  private async executeRecoveredApprovedTool(
    runtime: ActiveAgentRuntime,
    ticket: PendingApprovalView,
    resolution: ApprovalWaitResult,
    activeEvents: readonly AgentEventRecord[],
    origin: RecoveredApprovalOriginContext,
    stepId: string,
  ): Promise<ToolExecutionResult | null> {
    const signal = this.rehydrationAbortController.signal
    try {
      const batchItem = await runtime.pipeline.executeCall(
        {
          toolCallId: ticket.toolCallId,
          toolName: ticket.toolName,
          rawInput: resolution.editedArgs ?? origin.rawInput,
        },
        {
          sessionId: ticket.sessionId,
          turnId: ticket.turnId,
          stepId,
          principal: origin.principal,
          signal,
          loadedSkills: extractLoadedSkillsFromMessages(deriveMessages(activeEvents)),
          metadata: origin.metadata,
        },
      )
      return batchItem.result
    } catch (error: unknown) {
      if (signal.aborted) return null
      const errorCode = ElysiaError.is(error) ? error.code : ToolErrorCode.EXECUTION_FAILED
      const message = error instanceof Error ? error.message : String(error)
      const rawFailure: ToolExecutionResult = Object.freeze({
        ok: false,
        errorCode,
        isRetryable: false,
        content: Object.freeze([
          Object.freeze({
            type: ContentBlockType.TEXT,
            text: `Recovered tool "${ticket.toolName}" failed: ${message}`,
          }),
        ]),
      })
      return redactToolExecutionResult(rawFailure, this.options.redactor ?? createSecretRedactor())
    }
  }

  private async persistRejectedOrExpiredRehydration(
    runtime: ActiveAgentRuntime,
    ticket: PendingApprovalView,
    resolution: ApprovalWaitResult,
    origin: RecoveredApprovalOriginContext,
  ): Promise<void> {
    if (resolution.status === ApprovalStatus.APPROVED) return
    const failureInput = {
      sessionId: ticket.sessionId,
      turnId: ticket.turnId,
      stepId: origin.stepId,
      approvalId: ticket.id,
      toolCallId: ticket.toolCallId,
      toolName: ticket.toolName,
      status: resolution.status,
      resolvedByUserId: resolution.resolvedByUserId,
      reason: resolution.reason,
      createdAt: this.now(),
    }

    const eventsToAppend: AppendEventInput[] = []
    if (!origin.hasExistingToolResult) {
      eventsToAppend.push(buildRehydratedApprovalErrorResultEvent(failureInput))
    }

    const hasRemainingPending = await this.hasRemainingPendingApprovals(runtime, ticket.sessionId)
    if (!hasRemainingPending) {
      eventsToAppend.push(buildRehydratedApprovalAbortedEvent(failureInput))
    }
    const nextSessionStatus = hasRemainingPending
      ? AgentSessionStatus.WAITING_APPROVAL
      : AgentSessionStatus.IDLE

    await runtime.appender.appendBatchInSession(ticket.sessionId, eventsToAppend, {
      nextSessionStatus,
    })
    if (!hasRemainingPending) {
      this.scheduleFollowupDrain(ticket.sessionId)
    }
  }

  private async hasRemainingPendingApprovals(
    runtime: ActiveAgentRuntime,
    sessionId: string,
  ): Promise<boolean> {
    const pending = await runtime.approvalBroker.listPendingApprovals({
      sessionId,
      limit: REMAINING_PENDING_CHECK_LIMIT,
    })
    return pending.length > 0
  }

  private async validateStandaloneEditedArgs(
    appender: EventAppender,
    pipeline: FiveGateToolPipeline,
    request: EditedArgsValidationRequest,
  ): Promise<EditedArgsValidationResult> {
    const activeEvents = await appender.loadEventsFromLatestReplace(request.approval.sessionId)
    const origin = extractRecoveredApprovalOriginContext(activeEvents, {
      turnId: request.approval.turnId,
      toolCallId: request.approval.toolCallId,
      requestedByUserId: request.approval.requestedByUserId,
      fallbackArgs: request.approval.normalizedArgs,
    })
    const loadedSkills = extractLoadedSkillsFromMessages(deriveMessages(activeEvents))
    return pipeline.revalidateEditedArgsStandalone(
      request.approval,
      request.editedArgs,
      request.resolvedByUserId,
      {
        principal: origin.principal,
        loadedSkills,
        stepId: origin.stepId ?? undefined,
        signal: this.rehydrationAbortController.signal,
        metadata: origin.metadata,
      },
    )
  }

  private async scheduleStartupInboxDrains(runtime: ActiveAgentRuntime): Promise<void> {
    const sessionIds = await runtime.inbox.listSessionIdsWithPendingItems()
    if (sessionIds.length === 0 || !this.isAcceptingTurns) {
      return
    }
    this.startupInboxDrainTimer = setImmediate(() => {
      this.startupInboxDrainTimer = null
      if (!this.isAcceptingTurns) return
      const task = this.drainPersistedInboxSessions(sessionIds).finally(() => {
        this.pendingDispatchTasks.delete(task)
      })
      this.pendingDispatchTasks.add(task)
    })
    this.startupInboxDrainTimer.unref?.()
  }

  private cancelStartupInboxDrainTimer(): void {
    if (this.startupInboxDrainTimer === null) return
    clearImmediate(this.startupInboxDrainTimer)
    this.startupInboxDrainTimer = null
  }

  private async drainPersistedInboxSessions(sessionIds: readonly string[]): Promise<void> {
    for (const sessionId of sessionIds) {
      if (!this.isAcceptingTurns) return
      try {
        await this.drainSessionInbox(sessionId)
      } catch (error: unknown) {
        this.serviceCtx
          .logger(AGENT_LOGGER_SCOPE)
          .error(
            { err: error, sessionId },
            'failed to drain persisted DurableInbox session on startup',
          )
      }
    }
  }

  private partitionActiveTurnsByApprovalWaiter(runtime: ActiveAgentRuntime): {
    readonly awaitingApprovalTurns: readonly ActiveTurnEntry[]
    readonly nonApprovalTurns: readonly ActiveTurnEntry[]
  } {
    const awaitingApprovalTurns: ActiveTurnEntry[] = []
    const nonApprovalTurns: ActiveTurnEntry[] = []
    for (const active of this.activeTurnsById.values()) {
      if (runtime.approvalBroker.hasActiveWaiterForTurn(active.turnId)) {
        awaitingApprovalTurns.push(active)
      } else {
        nonApprovalTurns.push(active)
      }
    }
    return { awaitingApprovalTurns, nonApprovalTurns }
  }

  private async shutdownActiveWorkAndApprovals(runtime: ActiveAgentRuntime): Promise<void> {
    const graceMs = this.readLoopConfig().shutdownGraceMs
    this.rehydrationAbortController.abort(createAbortReasonError(DEFAULT_SHUTDOWN_ABORT_REASON))
    const { awaitingApprovalTurns, nonApprovalTurns } =
      this.partitionActiveTurnsByApprovalWaiter(runtime)

    for (const active of nonApprovalTurns) {
      active.abortController.abort(createAbortReasonError(DEFAULT_SHUTDOWN_ABORT_REASON))
    }
    await Promise.all([
      runtime.subagentManager.abortAllAndDrain({
        reason: DEFAULT_SHUTDOWN_ABORT_REASON,
        graceMs,
      }),
      waitWithGraceTimeout(
        [
          ...nonApprovalTurns.map((entry) => entry.done),
          ...this.activeRehydratedExecutionTasks,
          ...this.pendingDispatchTasks,
        ],
        graceMs,
      ),
    ])

    // Close EventAppender before detaching G3-suspended turns so TurnMachine skips premature
    // TOOL_ABORTED / IDLE writes and preserves WAITING_APPROVAL rows intact for restart recovery.
    if (awaitingApprovalTurns.length > 0) {
      await runtime.appender.flushAndClose()
    }
    runtime.approvalBroker.detachAllWaiters(DEFAULT_SHUTDOWN_ABORT_REASON)
    for (const active of awaitingApprovalTurns) {
      active.abortController.abort(createAbortReasonError(DEFAULT_SHUTDOWN_ABORT_REASON))
    }
    await waitWithGraceTimeout(
      awaitingApprovalTurns.map((entry) => entry.done),
      graceMs,
    )
    this.rehydratedApprovalSettledById.clear()
  }

  private cancelAllQueuedFollowups(reason: string): void {
    this.waitingSessionQueue.length = 0
    for (const [inboxId, waiter] of this.followupWaiters.entries()) {
      waiter.isCancelled = true
      waiter.detachSignalListener()
      this.followupWaiters.delete(inboxId)
      waiter.resolve(createCancelledOutcome(waiter.sessionId, inboxId, reason))
    }
  }

  private assertPerSessionQueueCapacity(sessionId: string, loopConfig: AgentLoopConfig): void {
    let queuedCount = 0
    for (const waiter of this.followupWaiters.values()) {
      if (waiter.sessionId === sessionId && !waiter.isCancelled) {
        queuedCount += 1
      }
    }
    if (queuedCount >= loopConfig.maxQueuedTurnsPerSession) {
      throw new ElysiaError({
        code: AgentErrorCode.CONCURRENCY_LIMIT,
        domain: ErrorDomain.AGENT,
        message: `Session "${sessionId}" reached maxQueuedTurnsPerSession (${String(loopConfig.maxQueuedTurnsPerSession)})`,
        httpStatus: HTTP_STATUS_TOO_MANY_REQUESTS,
        retryable: true,
        details: {
          sessionId,
          queuedTurns: queuedCount,
          maxQueuedTurnsPerSession: loopConfig.maxQueuedTurnsPerSession,
        },
      })
    }
  }

  private emitStartupExpiredApprovalEvents(report: CrashRecoveryReport): void {
    const resolvedAt = this.now()
    for (const expired of report.expiredApprovals) {
      this.serviceCtx.emit(
        AgentEventName.APPROVAL_RESOLVED,
        Object.freeze({
          approvalId: expired.id,
          sessionId: expired.sessionId,
          turnId: expired.turnId,
          toolCallId: expired.toolCallId,
          toolName: expired.toolName,
          status: ApprovalStatus.EXPIRED,
          resolvedByUserId: null,
          reason: 'approval_expired_during_recovery',
          resolvedAt,
        }),
      )
    }
  }

  private readLoopConfig(): AgentLoopConfig {
    const globalAgent = this.serviceCtx.config.getSnapshot().data.agent
    return AgentLoopConfigSchema.parse({
      defaultModel: globalAgent.defaultModel,
      defaultTemperature: globalAgent.defaultTemperature,
      maxStepsPerTurn: globalAgent.maxStepsPerTurn,
      maxConcurrentTurns: globalAgent.maxConcurrentTurns,
      maxQueuedSessions: globalAgent.maxQueuedSessions,
      maxQueuedTurnsPerSession: globalAgent.maxQueuedTurnsPerSession,
      ...this.options.loopConfig,
    })
  }

  private assertAcceptingTurns(): void {
    if (this.isAcceptingTurns && this.activeRuntime && !this.activeRuntime.appender.isClosed) {
      return
    }
    throw new ElysiaError({
      code: AgentErrorCode.SERVICE_STOPPING,
      domain: ErrorDomain.AGENT,
      message: 'AgentService is not active or is shutting down',
      httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
      retryable: true,
    })
  }

  private requireActiveRuntime(): ActiveAgentRuntime {
    if (!this.activeRuntime) {
      throw new ElysiaError({
        code: AgentErrorCode.SERVICE_STOPPING,
        domain: ErrorDomain.AGENT,
        message: 'AgentService runtime is not initialized',
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: true,
      })
    }
    return this.activeRuntime
  }
}
