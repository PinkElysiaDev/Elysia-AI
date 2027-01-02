import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { AgentSessionStatus, ApprovalStatus, EventSurface } from '@elysia-ai/database'
import {
  type Context,
  createSecretRedactor,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  type IdentityUsersMergedEvent,
  isPlainRecord,
  type SecretRedactor,
  Service,
} from '@elysia-ai/kernel'
import { TokenMeter } from '../llm/token-meter.ts'
import {
  type ContentBlock,
  ContentBlockType,
  EMPTY_TOKEN_USAGE_BUCKETS,
  LlmMessageRole,
  LlmReasoningEffort,
  type LlmToolDefinition,
} from '../llm/types.ts'
import type { McpManagerApi, McpProvider } from '../mcp/types.ts'
import {
  type CompactionConfig,
  CompactionConfigSchema,
  type CompactionEngine,
  type CompactionSummarizerFn,
  createCompactionEngine,
  createLlmCompactionSummarizer,
} from '../memory/compaction.ts'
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
  type AgentProfileDefinition,
  type AgentProfileRegistry,
  createAgentProfileRegistry,
} from '../prompt/profiles.ts'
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
import { type AgentEventsPage, EventAppender, generateUuidV7 } from '../session/store.ts'
import {
  type AgentEventRecord,
  AgentEventType,
  type AgentSessionRecord,
  type AppendEventInput,
  type CrashRecoveryReport,
  PlanResolution,
  type PlanResolvedPayload,
  type PrincipalRef,
  parsePrincipalRef,
  SessionErrorCode,
  type SessionModeChangedPayload,
  SessionModeChangeSource,
  type SessionTitleUpdatedPayload,
  SessionTitleUpdateSource,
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
  extractAbortReason,
  formatErrorMessage,
  normalizeOptionalTrimmedString,
  waitWithGraceTimeout,
} from '../tools/pipeline-shared.ts'
import {
  createBuiltinPlanTools,
  PLAN_LIFECYCLE_EVENT_TYPES,
  parseSubmittedPlanEvent,
  resolveLatestExecutionModeFromEvents,
  supersedePendingSessionPlans,
} from '../tools/plan-tools.ts'
import {
  createToolNamespaceGrant,
  createToolRegistry,
  type ToolRegistry,
} from '../tools/registry.ts'
import type { SandboxBackend, SandboxPolicy } from '../tools/sandbox/index.ts'
import {
  createSessionSetTitleTool,
  extractUserTextForTitle,
  MAX_SEED_TITLE_CHARS,
  MAX_SESSION_TITLE_CHARS,
  SESSION_SET_TITLE_TOOL_NAME,
  sanitizeSessionTitle,
} from '../tools/session-title-tool.ts'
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
  type ToolFilterContext,
  type ToolListFilter,
  type ToolRegistryChangeListener,
  TurnExecutionMode,
} from '../tools/types.ts'
import {
  createDurableInbox,
  type DurableInbox,
  type EnqueueInboxInput,
  KeyedSerialLock,
  resolveEffectiveInboxMode,
} from './inbox.ts'
import { TurnMachine } from './turn-machine.ts'
import {
  type ActiveTurnSnapshot,
  AgentErrorCode,
  AgentEventName,
  type AgentLoopConfig,
  AgentLoopConfigSchema,
  type AgentModeChangedEvent,
  type AgentServiceApi,
  type AgentStepContext,
  type AgentThreadView,
  type CreateAgentSessionInput,
  type ExecuteApprovedPlanInput,
  type ForkAgentSessionInput,
  InboxMode,
  type ListSessionEventsQuery,
  type PendingInboxItem,
  pickTurnExecutionTuning,
  type SubmitTurnInput,
  type TurnExecutionTuning,
  type TurnHandle,
  type TurnOutcome,
  TurnPhase,
  type UnregisteredToolCapabilityReport,
} from './types.ts'

const AGENT_SERVICE_KEY = 'agent' as const
const FILTERS_SERVICE_KEY = 'filters' as const
const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const IDENTITY_SERVICE_KEY = 'identity' as const
const AGENT_LOGGER_SCOPE = 'agent'
const AGENT_LIFECYCLE_EFFECT_LABEL = 'agent:loop-lifecycle'
const AGENT_PROFILE_EFFECT_PREFIX = 'agent:profile:'
const IDENTITY_USERS_MERGED_EVENT = 'identity/users-merged' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const IDENTITY_MERGE_LISTENER_NAME = 'agent:sessions'
const APPROVAL_RESOLVED_STATUS = 'resolved' as const
const RECOVERY_EXPIRED_APPROVAL_REASON = 'approval_expired_during_recovery'
const TOOL_REGISTRY_ADDED_KIND = 'added' as const
const DEFAULT_CONTEXT_CONTRIBUTOR_PRIORITY = 100
const DEFAULT_SHUTDOWN_ABORT_REASON = 'service_shutdown'
const DEFAULT_MANUAL_CANCEL_REASON = 'turn_cancelled'
const SESSION_ARCHIVED_CANCEL_REASON = 'session_archived'
const SESSION_DELETED_CANCEL_REASON = 'session_deleted'
const PLAN_DIR_SEGMENT = '.elysia'
const PLANS_SUBDIR_SEGMENT = 'plans'
const PLAN_FILE_PREFIX = 'plan-'
const PLAN_FILE_SUFFIX = '.md'
const SAFE_SESSION_FILENAME_PATTERN = /[^a-zA-Z0-9_-]/g
const SAFE_FILENAME_REPLACEMENT = '_'
const PLAN_FILE_ENCODING = 'utf8'
const FALLBACK_PRINCIPAL_DISPLAY_NAME = 'user'
const FALLBACK_PRINCIPAL_ROLE = 'member'
const PLAN_AND_MODE_EVENT_TYPES: readonly AgentEventType[] = Object.freeze([
  AgentEventType.SESSION_MODE_CHANGED,
  AgentEventType.PLAN_SUBMITTED,
  AgentEventType.PLAN_RESOLVED,
])
const USER_MESSAGE_EVENT_TYPES: readonly AgentEventType[] = Object.freeze([
  AgentEventType.USER_MESSAGE,
])
const ABORT_EVENT_NAME = 'abort' as const
const DATA_DIR_SEGMENT = 'data'
const SPILLS_DIR_SEGMENT = 'spills'
const EMPTY_LOADED_TEXT_SEPARATOR = '\n'
const FUSION_ALLOWED_TOOLS_METADATA_KEY = 'fusionAllowedTools'
const ENABLE_MEMORY_METADATA_KEY = 'enableMemory' as const
const MEMORY_CONTRIBUTOR_MARKER = 'memory' as const
const DEFAULT_SPILL_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1_000
const MIN_MAINTENANCE_INTERVAL_MS = 10
const TITLE_SUMMARY_TIMEOUT_MS = 15_000
const TITLE_SUMMARY_MAX_OUTPUT_TOKENS = 48
const TITLE_SUMMARY_TEMPERATURE = 0.2
const MAX_AUTO_SUMMARY_TITLE_CHARS = 32
const MIN_AUTO_SUMMARY_TITLE_CHARS = 2
const TITLE_SNIPPET_MAX_CHARS = 400
const TITLE_SUMMARY_TIMEOUT_ERROR_MESSAGE = 'session title summary timed out'
const EMPTY_SESSION_TITLE_ERROR_MESSAGE =
  'Session title must contain non-empty text after sanitization'
const TITLE_SUMMARY_USER_LABEL = '用户：'
const TITLE_SUMMARY_ASSISTANT_LABEL = '助手：'
const TITLE_SUMMARY_SYSTEM_PROMPT =
  '你是一个会话标题提炼器。根据用户的需求与助手的回复，输出一个简明准确的会话标题（使用与用户相同的语言，6~20个字，不加引号、句号、书名号或“标题：”前缀，只输出标题文本本身）。'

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
  /** Optional periodic interval (ms) for background `SpillStore.cleanupExpired()` sweeps (defaults to 6h). */
  readonly spillCleanupIntervalMs?: number
  /** Optional `SKILL.md` discovery, catalog token budget, and 428 gate overrides. */
  readonly skillsConfig?: Partial<SkillsConfig>
  /** Optional explicit ordered skill scan roots overriding `skillsConfig.roots`. */
  readonly skillRoots?: readonly (string | SkillRootDescriptor)[]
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
  readonly skillRegistry: SkillRegistry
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
  readonly stopIdentityMergeHook: Disposable
  readonly stopMaintenanceTimers: Disposable
  readonly builtinToolDisposables: readonly Disposable[]
}

interface ActiveTurnEntry {
  readonly turnId: string
  readonly sessionId: string
  readonly principal: PrincipalRef
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly filterContext?: ToolFilterContext
  readonly allowedTools?: readonly string[]
  readonly workingDirectory?: string
  readonly startedAt: number
  readonly abortController: AbortController
  readonly done: Promise<TurnOutcome>
  phase: TurnPhase
  stepCount: number
}

interface TurnAdmissionFlags {
  readonly shouldSkipPendingPlanSupersede?: boolean
  readonly shouldSkipModeChangedEvent?: boolean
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

interface AdmittedTurnInput extends SubmitTurnInput {
  readonly modelId: string
}

function extractSignalAbortReason(signal: AbortSignal): string {
  return extractAbortReason(signal, DEFAULT_MANUAL_CANCEL_REASON)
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

function joinTextContentBlocks(blocks: readonly ContentBlock[], separator: string = ''): string {
  const textParts: string[] = []
  for (const block of blocks) {
    if (block.type === ContentBlockType.TEXT) {
      textParts.push(block.text)
    }
  }
  return textParts.join(separator)
}

function collectToolResultText(result: ToolExecutionResult): string {
  return joinTextContentBlocks(result.content, EMPTY_LOADED_TEXT_SEPARATOR)
}

function formatAutoTitleSummaryPrompt(userSnippet: string, assistantSnippet: string): string {
  return `${TITLE_SUMMARY_USER_LABEL}${userSnippet}\n${TITLE_SUMMARY_ASSISTANT_LABEL}${assistantSnippet}`
}

function createUnrefTimeoutSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
  timeoutErrorMessage: string,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const timeoutController = new AbortController()
  const timeoutHandle = setTimeout(() => {
    timeoutController.abort(new Error(timeoutErrorMessage))
  }, timeoutMs)
  timeoutHandle.unref?.()
  return {
    signal: AbortSignal.any([parentSignal, timeoutController.signal]),
    dispose: () => {
      clearTimeout(timeoutHandle)
    },
  }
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

function extractStringListMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): readonly string[] | undefined {
  const candidate = metadata?.[key]
  if (!Array.isArray(candidate)) return undefined
  return candidate
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function appendNonEmptyPromptSections(
  target: string[],
  contribution: readonly string[] | string | null | undefined,
): void {
  if (typeof contribution === 'string') {
    if (contribution.trim().length > 0) {
      target.push(contribution)
    }
    return
  }
  if (!Array.isArray(contribution)) return
  for (const section of contribution) {
    if (typeof section === 'string' && section.trim().length > 0) {
      target.push(section)
    }
  }
}

function mergeTurnMetadata(
  base: Readonly<Record<string, unknown>> | undefined,
  isMemoryEnabled: boolean | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (isMemoryEnabled !== false) return base
  return { ...(base ?? {}), [ENABLE_MEMORY_METADATA_KEY]: false }
}

function createSessionNotFoundError(sessionId: string): ElysiaError {
  return new ElysiaError({
    code: SessionErrorCode.SESSION_NOT_FOUND,
    domain: ErrorDomain.AGENT,
    message: `Agent session "${sessionId}" does not exist`,
    httpStatus: HTTP_STATUS_NOT_FOUND,
    retryable: false,
    details: { sessionId },
  })
}

function createPlanAlreadyResolvedError(planId: string, detail: string): ElysiaError {
  return new ElysiaError({
    code: AgentErrorCode.PLAN_ALREADY_RESOLVED,
    domain: ErrorDomain.AGENT,
    message: `Plan "${planId}" ${detail}`,
    httpStatus: HTTP_STATUS_CONFLICT,
    retryable: false,
    details: { planId },
  })
}

function createPlanNotFoundError(sessionId: string, planId: string): ElysiaError {
  return new ElysiaError({
    code: AgentErrorCode.PLAN_NOT_FOUND,
    domain: ErrorDomain.AGENT,
    message: `Plan "${planId}" was not found in session "${sessionId}"`,
    httpStatus: HTTP_STATUS_NOT_FOUND,
    retryable: false,
    details: { sessionId, planId },
  })
}

function buildFallbackPrincipal(ownerUserId: string | null): PrincipalRef {
  return Object.freeze({
    userId: ownerUserId,
    displayName: ownerUserId ?? FALLBACK_PRINCIPAL_DISPLAY_NAME,
    role: FALLBACK_PRINCIPAL_ROLE,
    isAdmin: false,
  })
}

function buildApprovedPlanPromptSection(title: string, planMarkdown: string): string {
  return `<approved-plan title="${title}">\n${planMarkdown}\n</approved-plan>`
}

function formatApprovedPlanExecutionPrompt(title: string): string {
  return `请严格按照已批准的计划「${title}」逐步执行实施。`
}

function buildEnqueueInboxInput(
  input: SubmitTurnInput,
  requestedMode: InboxMode,
  activeTurnPrincipal: PrincipalRef | null,
  turnId?: string,
): EnqueueInboxInput {
  return {
    sessionId: input.sessionId,
    content: input.content,
    principal: input.principal,
    requestedMode,
    activeTurnPrincipal,
    ...(turnId !== undefined ? { turnId } : {}),
    modelId: input.modelId,
    systemSections: input.systemSections,
    metadata: input.metadata,
    ...(input.filterContext !== undefined ? { filterContext: input.filterContext } : {}),
    ...pickTurnExecutionTuning(input),
  }
}

function isMemoryContributor(contributor: AgentContextContributor): boolean {
  return contributor.id.toLowerCase().includes(MEMORY_CONTRIBUTOR_MARKER)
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
  private readonly redactor: SecretRedactor
  private readonly toolRegistry: ToolRegistry
  private readonly profileRegistry: AgentProfileRegistry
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
  private readonly executingPlanLocks = new Set<string>()
  private readonly agentExplicitlyTitledSessions = new Set<string>()
  private readonly autoSummarizedSessions = new Set<string>()
  private readonly initialSeedTitleBySession = new Map<string, string>()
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
    this.redactor = options?.redactor ?? createSecretRedactor()
    this.toolRegistry = createToolRegistry({
      shouldEnforceReservedNamespaces: true,
      matchesFilterContext: (ownerCtx, filterContext) =>
        this.matchesToolOwnerFilter(ownerCtx, filterContext),
    })
    this.profileRegistry = createAgentProfileRegistry()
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

  /** Attached long-term memory provider (`null` when `@elysia-ai/plugin-memory` is not loaded). */
  get memory(): MemoryServiceApi | null {
    return this.attachedMemoryBundle?.memory ?? null
  }

  /** Attached post-turn memory extractor (`null` when unavailable). */
  get memoryExtractor(): MemoryExtractorApi | null {
    return this.attachedMemoryBundle?.extractor ?? null
  }

  /** Attached periodic Dream consolidator (`null` when unavailable). */
  get dream(): DreamConsolidatorApi | null {
    return this.attachedMemoryBundle?.dream ?? null
  }

  /** Multi-root `SKILL.md` discovery registry and safe body loader. */
  get skills(): SkillRegistry {
    return this.requireActiveRuntime().skillRegistry
  }

  /** Attached MCP lifecycle coordinator (`null` when `@elysia-ai/plugin-mcp` is not loaded). */
  get mcp(): McpManagerApi | null {
    return this.attachedMcpProvider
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

  /**
   * Register a declarative source profile scoped to the calling plugin's lifecycle.
   *
   * @param profile - Declarative {@link AgentProfileDefinition} controlling prompt, memory, and tools.
   * @returns Idempotent {@link Disposable} unregistering the profile.
   */
  registerProfile(profile: AgentProfileDefinition): Disposable {
    const ownerCtx = this.ctx
    let disposeInner: Disposable | undefined
    const disposeEffect = ownerCtx.effect(() => {
      disposeInner = this.profileRegistry.register(profile)
      return disposeInner
    }, `${AGENT_PROFILE_EFFECT_PREFIX}${profile.id}`)
    return () => {
      disposeInner?.()
      disposeEffect()
    }
  }

  /**
   * Look up a registered source profile by exact `profileId`.
   *
   * @param profileId - Exact profile identifier.
   * @returns Matching {@link AgentProfileDefinition}, or `undefined` when not registered.
   */
  getProfile(profileId: string): AgentProfileDefinition | undefined {
    return this.profileRegistry.get(profileId)
  }

  /**
   * List all registered source profiles sorted deterministically by `id` (`en-US`).
   *
   * @returns Frozen list of {@link AgentProfileDefinition} entries.
   */
  listProfiles(): readonly AgentProfileDefinition[] {
    return this.profileRegistry.list()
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

  /**
   * Audit every registered tool (including deferred tools) against active permission capabilities.
   *
   * Uses a zero-import structural seam (`ctx.get('permissions', true)`) when explicit IDs are not
   * supplied, preserving Architecture Redline 2 (no static L3 -> L2 dependency).
   */
  auditToolCapabilities(
    registeredCapabilityIds?: ReadonlySet<string>,
  ): readonly UnregisteredToolCapabilityReport[] {
    const knownCapabilities = registeredCapabilityIds ?? this.readRegisteredPermissionCapabilities()
    if (knownCapabilities === null) return Object.freeze([])

    const findings: UnregisteredToolCapabilityReport[] = []
    for (const metadata of this.toolRegistry.list({ includeDeferred: true })) {
      const missing = metadata.requiredCapabilities.filter((cap) => !knownCapabilities.has(cap))
      if (missing.length > 0) {
        findings.push(
          Object.freeze({
            toolName: metadata.name,
            missingCapabilities: Object.freeze(missing),
          }),
        )
      }
    }
    return Object.freeze(findings)
  }

  private readRegisteredPermissionCapabilities(): ReadonlySet<string> | null {
    const permissions = this.serviceCtx.get(PERMISSIONS_SERVICE_KEY, true) as
      | { listCapabilities?(): readonly { readonly id: string }[] }
      | undefined
    if (permissions === undefined || typeof permissions.listCapabilities !== 'function') {
      return null
    }
    return new Set(permissions.listCapabilities().map((spec) => spec.id))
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
        self.profileRegistry.clear()
        self.toolRegistry.clear()
        runtime.skillRegistry.clear()
        self.clearSessionTitleState()
        await runtime.appender.flushAndClose()
        self.activeRuntime = null
      }

      const started = await self.startRuntimeSubsystems(runtime)
      yield async () => {
        await self.stopRuntimeSubsystems(started)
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
    const modelId = this.resolveEffectiveModelId(input.modelId, this.readLoopConfig().defaultModel)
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
   * @param input - Routing metadata, optional inclusive `upToSeq` cutoff, and optional model override.
   * @returns Frozen {@link AgentSessionRecord} reflecting the newly seeded forked session.
   */
  async forkSession(
    sourceSessionId: string,
    input: ForkAgentSessionInput,
  ): Promise<AgentSessionRecord> {
    const { appender } = this.requireActiveRuntime()
    const sourceSession = await appender.getSession(sourceSessionId)
    if (!sourceSession) {
      throw createSessionNotFoundError(sourceSessionId)
    }

    const sourceTitle = await appender.resolveSingleSessionTitle(
      sourceSession.id,
      this.deriveLegacyUserEventTitle,
    )
    const { upToSeq, ...createInput } = input
    const allSourceEvents = await appender.loadEventsFromLatestReplace(sourceSession.id)
    const prefix = extractCompletedTurnPrefix(allSourceEvents, upToSeq)
    const modelId = this.resolveEffectiveModelId(createInput.modelId, sourceSession.modelId)
    const created = await appender.createSession({
      ...createInput,
      modelId,
      parentSessionId: sourceSession.id,
    })
    if (prefix.events.length > 0) {
      await seedForkedSessionEvents(appender, created.id, prefix.events)
    }
    const isExplicitEmptyCutoff = upToSeq !== undefined && prefix.events.length === 0
    if (sourceTitle !== null && !isExplicitEmptyCutoff) {
      await this.inheritForkedSessionTitle(appender, created.id, sourceTitle)
    }
    return (await this.getSession(created.id)) ?? created
  }

  private async inheritForkedSessionTitle(
    appender: EventAppender,
    sessionId: string,
    sourceTitle: string,
  ): Promise<void> {
    const inheritedTitle = await appender.resolveSingleSessionTitle(sessionId)
    if (inheritedTitle !== null) return
    await this.appendSessionTitleUpdatedEvent(appender, {
      sessionId,
      turnId: generateUuidV7(this.now()),
      stepId: null,
      title: sourceTitle,
      source: SessionTitleUpdateSource.INITIAL,
    })
  }

  /**
   * Fetch a persisted Agent session by primary ID, enriched with its event-sourced title.
   *
   * @param sessionId - Target session identifier.
   * @returns Frozen {@link AgentSessionRecord}, or `null` if not found.
   */
  async getSession(sessionId: string): Promise<AgentSessionRecord | null> {
    const { appender } = this.requireActiveRuntime()
    const session = await appender.getSession(sessionId)
    return session ? this.enrichSessionTitle(appender, session) : null
  }

  /**
   * Resolve authoritative session titles from `session.title_updated` events with legacy fallback.
   *
   * @param sessionIds - Target session identifiers.
   * @returns Map of session IDs to their resolved non-empty titles.
   */
  async resolveSessionTitles(sessionIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    return this.requireActiveRuntime().appender.resolveSessionTitles(
      sessionIds,
      this.deriveLegacyUserEventTitle,
    )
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
   * Restore an archived session back to `idle` without modifying `updated_at`.
   *
   * @param sessionId - Target session identifier.
   */
  async unarchiveSession(sessionId: string): Promise<void> {
    const { appender } = this.requireActiveRuntime()
    await this.sessionAdmissionLocks.runExclusive(sessionId, () =>
      appender.unarchiveSession(sessionId),
    )
  }

  /**
   * Cancel active work and permanently delete a session and its owned event/approval rows.
   *
   * @param sessionId - Target session identifier.
   */
  async deleteSession(sessionId: string): Promise<void> {
    const { appender } = this.requireActiveRuntime()
    this.archivingSessions.add(sessionId)
    try {
      await this.sessionAdmissionLocks.runExclusive(sessionId, async () => {
        await this.cancelSessionWorkLocked(sessionId, SESSION_DELETED_CANCEL_REASON)
        await appender.deleteSession(sessionId)
        this.clearSessionTitleState(sessionId)
      })
    } finally {
      this.archivingSessions.delete(sessionId)
    }
  }

  /**
   * Atomically approve a submitted Plan snapshot and launch its execution turn in `default` mode.
   *
   * Guarded by both a synchronous in-memory single-flight lock and persisted `plan.resolved`
   * / newer `plan.submitted` checks so any plan can only be executed once.
   *
   * @param input - Target session, plan ID, optional caller principal, and turn tuning overrides.
   * @returns {@link TurnHandle} for the newly admitted implementation turn.
   */
  async executePlan(input: ExecuteApprovedPlanInput): Promise<TurnHandle> {
    const lockKey = `${input.sessionId}:${input.planId}`
    if (this.executingPlanLocks.has(lockKey)) {
      throw createPlanAlreadyResolvedError(input.planId, 'is already being executed or resolved')
    }
    this.executingPlanLocks.add(lockKey)
    try {
      this.assertAcceptingTurns()
      if (input.signal?.aborted) {
        throw createAbortReasonError(extractSignalAbortReason(input.signal))
      }
      return await this.sessionAdmissionLocks.runExclusive(input.sessionId, () =>
        this.executeApprovedPlanLocked(input),
      )
    } finally {
      this.executingPlanLocks.delete(lockKey)
    }
  }

  private async executeApprovedPlanLocked(input: ExecuteApprovedPlanInput): Promise<TurnHandle> {
    const session = await this.requireMutableSession(input.sessionId)
    if (this.activeTurnsBySession.has(input.sessionId)) {
      throw new ElysiaError({
        code: AgentErrorCode.SESSION_BUSY,
        domain: ErrorDomain.AGENT,
        message: `Agent session "${input.sessionId}" is busy with an active turn`,
        httpStatus: HTTP_STATUS_CONFLICT,
        retryable: true,
        details: { sessionId: input.sessionId },
      })
    }

    const runtime = this.requireActiveRuntime()
    const targetPlan = await this.resolveExecutablePlan(runtime.appender, input)
    const nowMs = this.now()
    const approvalTurnId = generateUuidV7(nowMs)
    await this.commitPlanApprovalEvents(
      runtime.appender,
      input.sessionId,
      input.planId,
      approvalTurnId,
      nowMs,
    )
    await this.writeApprovedPlanArtifact(
      input.sessionId,
      targetPlan.plan,
      input.tuning?.workingDirectory,
    )

    const principal =
      input.caller ?? (await this.resolvePlanCallerPrincipal(runtime.appender, session))
    const systemSections = [
      ...(input.systemSections ?? []),
      buildApprovedPlanPromptSection(targetPlan.title, targetPlan.plan),
    ]
    const tuning = pickTurnExecutionTuning(input.tuning ?? {})

    return this.admitTurnSubmission(
      {
        sessionId: input.sessionId,
        content: [
          {
            type: ContentBlockType.TEXT,
            text: formatApprovedPlanExecutionPrompt(targetPlan.title),
          },
        ],
        principal,
        ...tuning,
        executionMode: TurnExecutionMode.DEFAULT,
        modelId: input.modelId,
        systemSections,
        metadata: input.metadata,
        filterContext: input.filterContext,
        signal: input.signal,
      },
      { shouldSkipPendingPlanSupersede: true, shouldSkipModeChangedEvent: true },
    )
  }

  private async resolveExecutablePlan(
    appender: EventAppender,
    input: ExecuteApprovedPlanInput,
  ): Promise<{ readonly planId: string; readonly title: string; readonly plan: string }> {
    const planEvents = await appender.loadEventsByTypes(input.sessionId, PLAN_LIFECYCLE_EVENT_TYPES)
    let targetPlan: ReturnType<typeof parseSubmittedPlanEvent> = null
    for (const event of planEvents) {
      const parsed = parseSubmittedPlanEvent(event)
      if (parsed && parsed.planId === input.planId) {
        targetPlan = parsed
      }
    }
    if (!targetPlan) {
      throw createPlanNotFoundError(input.sessionId, input.planId)
    }

    const isAlreadyResolved = planEvents.some(
      (event) =>
        event.type === AgentEventType.PLAN_RESOLVED &&
        isPlainRecord(event.payload) &&
        event.payload.planId === input.planId,
    )
    const hasNewerPlan = planEvents.some(
      (event) => event.seq > targetPlan.seq && parseSubmittedPlanEvent(event) !== null,
    )
    if (isAlreadyResolved || hasNewerPlan) {
      throw createPlanAlreadyResolvedError(input.planId, 'is already resolved or superseded')
    }
    return targetPlan
  }

  private async commitPlanApprovalEvents(
    appender: EventAppender,
    sessionId: string,
    planId: string,
    approvalTurnId: string,
    nowMs: number,
  ): Promise<void> {
    const resolvedPayload: PlanResolvedPayload = {
      planId,
      resolution: PlanResolution.EXECUTED,
      resolvedAt: nowMs,
    }
    const modePayload: SessionModeChangedPayload = {
      executionMode: TurnExecutionMode.DEFAULT,
      source: SessionModeChangeSource.PLAN_APPROVAL,
      planId,
    }
    await appender.appendBatchInSession(sessionId, [
      {
        sessionId,
        turnId: approvalTurnId,
        stepId: null,
        type: AgentEventType.PLAN_RESOLVED,
        surface: EventSurface.APPEND,
        payload: resolvedPayload as unknown as Readonly<Record<string, unknown>>,
        createdAt: nowMs,
      },
      {
        sessionId,
        turnId: approvalTurnId,
        stepId: null,
        type: AgentEventType.SESSION_MODE_CHANGED,
        surface: EventSurface.APPEND,
        payload: modePayload as unknown as Readonly<Record<string, unknown>>,
        createdAt: nowMs,
      },
    ])
    this.emitModeChangedEvent({
      sessionId,
      turnId: approvalTurnId,
      ...modePayload,
    })
  }

  private async writeApprovedPlanArtifact(
    sessionId: string,
    planMarkdown: string,
    workingDirectory?: string,
  ): Promise<void> {
    const baseDir =
      normalizeOptionalTrimmedString(workingDirectory) ??
      this.options.workspaceRoot ??
      process.cwd()
    const sanitizedSessionId = sessionId.replace(
      SAFE_SESSION_FILENAME_PATTERN,
      SAFE_FILENAME_REPLACEMENT,
    )
    const plansDir = path.join(baseDir, PLAN_DIR_SEGMENT, PLANS_SUBDIR_SEGMENT)
    const filePath = path.join(
      plansDir,
      `${PLAN_FILE_PREFIX}${sanitizedSessionId}${PLAN_FILE_SUFFIX}`,
    )
    try {
      await mkdir(plansDir, { recursive: true })
      await writeFile(filePath, planMarkdown, PLAN_FILE_ENCODING)
    } catch (error: unknown) {
      this.serviceCtx
        .logger(AGENT_LOGGER_SCOPE)
        .warn({ err: error, sessionId, filePath }, 'failed to persist approved plan markdown file')
    }
  }

  private async resolvePlanCallerPrincipal(
    appender: EventAppender,
    session: AgentSessionRecord,
  ): Promise<PrincipalRef> {
    const userEvents = await appender.loadEventsByTypes(session.id, USER_MESSAGE_EVENT_TYPES)
    for (let index = userEvents.length - 1; index >= 0; index -= 1) {
      const parsed = parsePrincipalRef(userEvents[index]?.payload.principal)
      if (parsed !== null) {
        return parsed
      }
    }
    return buildFallbackPrincipal(session.ownerUserId)
  }

  private emitModeChangedEvent(event: AgentModeChangedEvent): void {
    try {
      this.serviceCtx.emit(AgentEventName.MODE_CHANGED, Object.freeze(event))
    } catch (error: unknown) {
      this.serviceCtx
        .logger(AGENT_LOGGER_SCOPE)
        .warn(
          { err: error, sessionId: event.sessionId, turnId: event.turnId },
          'agent/mode-changed observer failed',
        )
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
    const runtime = this.requireActiveRuntime()
    const cancelledWaiters = await this.cancelSessionQueuedWaitersLocked(sessionId, reason)
    const cancelledSubagents = await runtime.subagentManager.cancelByParent(sessionId, reason)
    const activeTurn = this.activeTurnsBySession.get(sessionId)
    let hasCancelledActive = false
    if (activeTurn) {
      await this.abortActiveTurnAndAwait(activeTurn, reason)
      hasCancelledActive = true
    }
    const cancelledPending = runtime.appender.isClosed
      ? 0
      : await runtime.inbox.cancelAllPending(sessionId, reason)
    return (
      cancelledWaiters > 0 || cancelledSubagents > 0 || hasCancelledActive || cancelledPending > 0
    )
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
      await this.abortActiveTurnAndAwait(active, reason)
      return true
    }

    const waiter = this.followupWaiters.get(turnId)
    if (!waiter) return false

    return this.sessionAdmissionLocks.runExclusive(waiter.sessionId, async () => {
      const promotedActive = this.activeTurnsById.get(turnId)
      if (promotedActive) {
        await this.abortActiveTurnAndAwait(promotedActive, reason)
        return true
      }
      if (waiter.isCancelled) return false
      await this.finalizeCancelledWaiterLocked(waiter, reason)
      return true
    })
  }

  private async abortActiveTurnAndAwait(
    activeTurn: ActiveTurnEntry,
    reason: string,
  ): Promise<void> {
    activeTurn.abortController.abort(createAbortReasonError(reason))
    await activeTurn.done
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
   * Paginate persisted session events using forward cursor pagination (default) or tail/backward
   * pagination when `isTail` is `true` or `beforeSeq` is provided.
   *
   * @param sessionId - Target session identifier.
   * @param query - Optional `afterSeq`, `beforeSeq`, `isTail`, `cursor`, and `limit` parameters.
   * @returns Cursor-paginated {@link AgentEventsPage} of frozen {@link AgentEventRecord} rows.
   */
  async listEvents(sessionId: string, query?: ListSessionEventsQuery): Promise<AgentEventsPage> {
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
    const rawSession = await appender.getSession(sessionId)
    if (!rawSession) return null

    const [session, eventsPage, activeWindow] = await Promise.all([
      this.enrichSessionTitle(appender, rawSession),
      appender.listEvents(sessionId, query),
      appender.loadEventsFromLatestReplace(sessionId),
    ])
    return Object.freeze({
      session,
      events: eventsPage.items,
      messages: deriveMessages(activeWindow),
      activeTurn: this.getActiveTurn(sessionId),
      nextCursor: eventsPage.nextCursor,
      ...(eventsPage.prevCursor !== undefined ? { prevCursor: eventsPage.prevCursor } : {}),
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
    const outcome = await runtime.approvalBroker.resolveApproval(input)
    await this.awaitRehydratedApprovalIfResolved(input.approvalId, outcome)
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
    const outcome = await runtime.approvalBroker.cancelApproval(
      approvalId,
      resolvedByUserId,
      reason,
    )
    await this.awaitRehydratedApprovalIfResolved(approvalId, outcome)
    return outcome
  }

  private async awaitRehydratedApprovalIfResolved(
    approvalId: string,
    outcome: ApprovalBrokerResolveResult,
  ): Promise<void> {
    if (outcome.status !== APPROVAL_RESOLVED_STATUS) return
    const settled = this.rehydratedApprovalSettledById.get(approvalId)
    if (settled !== undefined) {
      await settled
    }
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
    const contextSubsystems = this.createContextSubsystems(appender, logger)
    const parsedSkills = SkillsConfigSchema.parse(this.options.skillsConfig ?? {})
    const checkSkillGate = parsedSkills.enforceSkillGate428
      ? checkLoadedSkillsAgainstGate
      : undefined
    const tools = this.createToolsSubsystems(
      appender,
      contextSubsystems.spillStore,
      parsedSkills,
      checkSkillGate,
      logger,
    )
    const subagentManager = this.createSubagentSubsystem({
      appender,
      inbox,
      spillStore: contextSubsystems.spillStore,
      tokenMeter: contextSubsystems.tokenMeter,
      compaction: contextSubsystems.compaction,
      approvalBroker: tools.approvalBroker,
      skillRegistry: tools.skillRegistry,
      toolSearch: tools.toolSearch,
      checkSkillGate,
      logger,
    })
    return { appender, inbox, ...contextSubsystems, ...tools, subagentManager }
  }

  private createContextSubsystems(
    appender: EventAppender,
    logger: ReturnType<Context['logger']>,
  ): Pick<ActiveAgentRuntime, 'spillStore' | 'tokenMeter' | 'compaction'> {
    const spillStore = createSpillStore({
      rootDir: resolveDefaultSpillDir(this.options.workspaceRoot, this.options.spillDir),
      thresholdBytes: this.options.spillConfig?.spillThresholdBytes,
      previewChars: this.options.spillConfig?.spillPreviewChars,
      ttlMs: this.options.spillConfig?.ttlMs,
      logger,
      now: this.now,
    })
    const { tokenMeter, compaction } = this.createCompactionSubsystem(appender, logger)
    return { spillStore, tokenMeter, compaction }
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

  private createToolsSubsystems(
    appender: EventAppender,
    spillStore: SpillStore,
    parsedSkills: SkillsConfig,
    checkSkillGate: SkillGateValidator | undefined,
    logger: ReturnType<Context['logger']>,
  ): Pick<ActiveAgentRuntime, 'approvalBroker' | 'skillRegistry' | 'toolSearch' | 'pipeline'> {
    const loopConfig = this.readLoopConfig()
    const globalAgent = this.serviceCtx.config.getSnapshot().data.agent
    const approvalBroker = createApprovalBroker({
      db: this.serviceCtx.db,
      ctx: this.serviceCtx,
      approvalTimeoutMs:
        this.options.approvalTimeoutMs ?? globalAgent.toolsSecurity?.approvalTimeoutMs,
      approvalSweepIntervalMs:
        this.options.approvalSweepIntervalMs ?? globalAgent.toolsSecurity?.approvalSweepIntervalMs,
      allowSelfApproval: () =>
        this.options.allowSelfApproval ??
        this.serviceCtx.config.getSnapshot().data.agent.toolsSecurity?.allowSelfApproval ??
        true,
      redactor: this.redactor,
      now: this.now,
    })
    const skillRegistry = new SkillRegistry({
      workspaceRoot: this.options.workspaceRoot,
      roots: this.options.skillRoots ?? parsedSkills.roots,
      indexTokenBudget: parsedSkills.indexTokenBudget,
      logger,
    })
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
      redactor: this.redactor,
      spillToolOutput: (context) => spillOversizedToolResult(spillStore, context),
    })
    approvalBroker.setDefaultEditedArgsValidator((request) =>
      this.validateStandaloneEditedArgs(appender, pipeline, request),
    )
    return { approvalBroker, skillRegistry, toolSearch, pipeline }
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
      resolveParentWorkingDirectory: (parentSessionId) =>
        this.activeTurnsBySession.get(parentSessionId)?.workingDirectory,
      onApprovalMirrored: this.options.onSubagentApprovalMirrored,
      onApprovalResolvedMirrored: this.options.onSubagentApprovalResolvedMirrored,
      onParentInboxEnqueued: (parentSessionId) => {
        this.scheduleFollowupDrain(parentSessionId)
      },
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

  private matchesToolOwnerFilter(ownerCtx: Context, filterContext: ToolFilterContext): boolean {
    const filters = this.serviceCtx.get(FILTERS_SERVICE_KEY, true) as
      | { matchesContext?(targetCtx: Context, input: ToolFilterContext): boolean }
      | undefined
    if (typeof filters?.matchesContext !== 'function') {
      return true
    }
    return filters.matchesContext(ownerCtx, filterContext)
  }

  private resolveParentAllowedToolsForSession(
    toolSearch: ToolSearch,
    parentSessionId: string,
  ): readonly string[] {
    const activeTurn = this.activeTurnsBySession.get(parentSessionId)
    let allowedNames = toolSearch
      .getVisibleDefinitions(parentSessionId, activeTurn?.filterContext)
      .map((def) => def.name)
    if (activeTurn?.allowedTools !== undefined) {
      const turnAllowedSet = new Set(activeTurn.allowedTools)
      allowedNames = allowedNames.filter((toolName) => turnAllowedSet.has(toolName))
    }
    const fusionAllowedTools = extractStringListMetadata(
      activeTurn?.metadata,
      FUSION_ALLOWED_TOOLS_METADATA_KEY,
    )
    if (fusionAllowedTools !== undefined) {
      const fusionAllowedSet = new Set(fusionAllowedTools)
      allowedNames = allowedNames.filter((toolName) => fusionAllowedSet.has(toolName))
    }
    return allowedNames
  }

  private async startRuntimeSubsystems(
    runtime: ActiveAgentRuntime,
  ): Promise<StartedSubsystemsHandle> {
    const logger = this.serviceCtx.logger(AGENT_LOGGER_SCOPE)
    await runtime.skillRegistry.reload()
    await runtime.subagentManager.reloadProfiles()

    const builtinToolDisposables = this.registerBuiltinTools(runtime, logger)
    const stopApprovalSweeper = runtime.approvalBroker.startExpirySweeper()
    const stopMaintenanceTimers = this.startSpillMaintenance(runtime, logger)
    const stopIdentityMergeHook = this.bindIdentityMergeHook()
    const stopToolCapabilityAuditHook = this.bindToolCapabilityAuditHook(logger)
    const stopContextContributorsHook = this.serviceCtx.on(
      AgentEventName.PRE_STEP,
      async (stepCtx, next) => {
        await this.applyContextContributors(stepCtx, logger)
        return next()
      },
    )
    return {
      stopApprovalSweeper,
      stopIdentityMergeHook: () => {
        stopContextContributorsHook()
        stopToolCapabilityAuditHook()
        stopIdentityMergeHook()
      },
      stopMaintenanceTimers,
      builtinToolDisposables,
    }
  }

  private registerBuiltinTools(
    runtime: ActiveAgentRuntime,
    logger: ReturnType<Context['logger']>,
  ): readonly Disposable[] {
    const disposables: Disposable[] = [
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
        disposables.push(
          this.toolRegistry.register(tool, this.serviceCtx, {
            namespaceGrant: BUILTIN_SUBAGENT_GRANT,
          }),
        )
      }
    }
    for (const planTool of createBuiltinPlanTools()) {
      if (this.toolRegistry.has(planTool.name)) continue
      disposables.push(this.toolRegistry.register(planTool, this.serviceCtx))
    }
    if (!this.toolRegistry.has(SESSION_SET_TITLE_TOOL_NAME)) {
      disposables.push(
        this.toolRegistry.register(
          createSessionSetTitleTool({
            onSetTitle: (params) => this.handleSessionSetTitleTool(runtime.appender, params),
          }),
          this.serviceCtx,
        ),
      )
    }
    return Object.freeze(disposables)
  }

  private async handleSessionSetTitleTool(
    appender: EventAppender,
    params: {
      readonly sessionId: string
      readonly turnId: string
      readonly stepId: string
      readonly rawTitle: string
    },
  ): Promise<string> {
    const cleanTitle = sanitizeSessionTitle(
      this.redactor.redactString(params.rawTitle),
      MAX_SESSION_TITLE_CHARS,
      { shouldAppendEllipsis: true },
    )
    if (cleanTitle === null) {
      throw new ElysiaError({
        code: SessionErrorCode.EVENT_INVALID,
        domain: ErrorDomain.AGENT,
        message: EMPTY_SESSION_TITLE_ERROR_MESSAGE,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
        retryable: false,
      })
    }
    this.agentExplicitlyTitledSessions.add(params.sessionId)
    await this.appendSessionTitleUpdatedEvent(appender, {
      sessionId: params.sessionId,
      turnId: params.turnId,
      stepId: params.stepId,
      title: cleanTitle,
      source: SessionTitleUpdateSource.AGENT,
    })
    return cleanTitle
  }

  private clearSessionTitleState(sessionId?: string): void {
    if (sessionId === undefined) {
      this.agentExplicitlyTitledSessions.clear()
      this.autoSummarizedSessions.clear()
      this.initialSeedTitleBySession.clear()
      return
    }
    this.agentExplicitlyTitledSessions.delete(sessionId)
    this.autoSummarizedSessions.delete(sessionId)
    this.initialSeedTitleBySession.delete(sessionId)
  }

  private readonly deriveLegacyUserEventTitle = (event: AgentEventRecord): string | null => {
    if (!Array.isArray(event.payload.content)) return null
    return this.deriveRedactedSeedTitle(event.payload.content as readonly ContentBlock[])
  }

  private async enrichSessionTitle(
    appender: EventAppender,
    session: AgentSessionRecord,
  ): Promise<AgentSessionRecord> {
    const title = await appender.resolveSingleSessionTitle(
      session.id,
      this.deriveLegacyUserEventTitle,
    )
    if (title === session.title) return session
    return Object.freeze({ ...session, title })
  }

  private deriveRedactedSeedTitle(content: readonly ContentBlock[]): string | null {
    const rawUserText = extractUserTextForTitle(content)
    if (rawUserText === null) return null
    return sanitizeSessionTitle(
      this.redactor.redactString(rawUserText.slice(0, TITLE_SNIPPET_MAX_CHARS)),
      MAX_SEED_TITLE_CHARS,
      { shouldAppendEllipsis: true },
    )
  }

  private async appendSessionTitleUpdatedEvent(
    appender: EventAppender,
    params: {
      readonly sessionId: string
      readonly turnId: string
      readonly stepId: string | null
      readonly title: string
      readonly source: SessionTitleUpdateSource
    },
  ): Promise<void> {
    if (appender.isClosed) return
    const payload: SessionTitleUpdatedPayload = {
      title: params.title,
      source: params.source,
    }
    await appender.append({
      sessionId: params.sessionId,
      turnId: params.turnId,
      stepId: params.stepId,
      type: AgentEventType.SESSION_TITLE_UPDATED,
      surface: EventSurface.EPHEMERAL,
      payload: payload as unknown as Readonly<Record<string, unknown>>,
      createdAt: this.now(),
    })
  }

  private async seedInitialSessionTitle(
    appender: EventAppender,
    sessionId: string,
    content: readonly ContentBlock[],
    turnId: string,
  ): Promise<void> {
    if (this.agentExplicitlyTitledSessions.has(sessionId)) {
      return
    }
    const existingTitle = await appender.resolveSingleSessionTitle(
      sessionId,
      this.deriveLegacyUserEventTitle,
    )
    if (existingTitle !== null) return
    const seedTitle = this.deriveRedactedSeedTitle(content)
    if (seedTitle === null) return
    this.initialSeedTitleBySession.set(sessionId, seedTitle)
    await this.appendSessionTitleUpdatedEvent(appender, {
      sessionId,
      turnId,
      stepId: null,
      title: seedTitle,
      source: SessionTitleUpdateSource.INITIAL,
    })
  }

  private maybeScheduleAutoTitleSummary(params: {
    readonly sessionId: string
    readonly turnId: string
    readonly modelId: string
    readonly userContent: readonly ContentBlock[]
    readonly assistantText: string
  }): void {
    if (!this.readLoopConfig().enableAutoTitleSummary) {
      return
    }
    const seedTitle = this.initialSeedTitleBySession.get(params.sessionId)
    if (
      seedTitle === undefined ||
      this.autoSummarizedSessions.has(params.sessionId) ||
      this.agentExplicitlyTitledSessions.has(params.sessionId)
    ) {
      return
    }
    const runtime = this.activeRuntime
    if (
      !runtime ||
      runtime.appender.isClosed ||
      typeof this.serviceCtx.llm?.complete !== 'function'
    ) {
      return
    }
    this.autoSummarizedSessions.add(params.sessionId)
    this.trackMaintenanceTask(this.runAutoTitleSummary(runtime, { ...params, seedTitle }))
  }

  private canApplyAutoSummaryTitle(runtime: ActiveAgentRuntime, sessionId: string): boolean {
    return (
      !this.agentExplicitlyTitledSessions.has(sessionId) &&
      !runtime.appender.isClosed &&
      !this.rehydrationAbortController.signal.aborted
    )
  }

  private async requestAutoTitleSummaryText(
    params: {
      readonly modelId: string
      readonly userContent: readonly ContentBlock[]
      readonly assistantText: string
    },
    signal: AbortSignal,
  ): Promise<string | null> {
    const rawUserSnippet = (extractUserTextForTitle(params.userContent) ?? '').slice(
      0,
      TITLE_SNIPPET_MAX_CHARS,
    )
    const redactedUserSnippet = this.redactor.redactString(rawUserSnippet)
    const redactedAssistantSnippet = this.redactor.redactString(
      params.assistantText.trim().slice(0, TITLE_SNIPPET_MAX_CHARS),
    )
    const completion = await this.serviceCtx.llm.complete({
      modelId: params.modelId,
      system: [TITLE_SUMMARY_SYSTEM_PROMPT],
      messages: [
        {
          role: LlmMessageRole.USER,
          content: [
            {
              type: ContentBlockType.TEXT,
              text: formatAutoTitleSummaryPrompt(redactedUserSnippet, redactedAssistantSnippet),
            },
          ],
        },
      ],
      maxOutputTokens: TITLE_SUMMARY_MAX_OUTPUT_TOKENS,
      temperature: TITLE_SUMMARY_TEMPERATURE,
      reasoningEffort: LlmReasoningEffort.OFF,
      signal,
    })
    const rawSummary = joinTextContentBlocks(completion.content)
    const cleanSummary = sanitizeSessionTitle(
      this.redactor.redactString(rawSummary),
      MAX_AUTO_SUMMARY_TITLE_CHARS,
      { shouldAppendEllipsis: false },
    )
    if (cleanSummary === null || cleanSummary.length < MIN_AUTO_SUMMARY_TITLE_CHARS) {
      return null
    }
    return cleanSummary
  }

  private async runAutoTitleSummary(
    runtime: ActiveAgentRuntime,
    params: {
      readonly sessionId: string
      readonly turnId: string
      readonly modelId: string
      readonly seedTitle: string
      readonly userContent: readonly ContentBlock[]
      readonly assistantText: string
    },
  ): Promise<void> {
    const summaryTimeout = createUnrefTimeoutSignal(
      this.rehydrationAbortController.signal,
      TITLE_SUMMARY_TIMEOUT_MS,
      TITLE_SUMMARY_TIMEOUT_ERROR_MESSAGE,
    )
    try {
      const cleanSummary = await this.requestAutoTitleSummaryText(params, summaryTimeout.signal)
      if (cleanSummary === null || !this.canApplyAutoSummaryTitle(runtime, params.sessionId)) {
        return
      }
      const currentTitle = await runtime.appender.resolveSingleSessionTitle(params.sessionId)
      if (
        currentTitle !== params.seedTitle ||
        !this.canApplyAutoSummaryTitle(runtime, params.sessionId)
      ) {
        return
      }
      await this.appendSessionTitleUpdatedEvent(runtime.appender, {
        sessionId: params.sessionId,
        turnId: params.turnId,
        stepId: null,
        title: cleanSummary,
        source: SessionTitleUpdateSource.AUTO_SUMMARY,
      })
    } catch {
      // Keep the deterministic seed title intact when offline or mock providers fail.
    } finally {
      summaryTimeout.dispose()
    }
  }

  private bindIdentityMergeHook(): Disposable {
    const handledMergeEvents = new WeakSet<IdentityUsersMergedEvent>()
    const runDedupedMergeHandler = async (event: IdentityUsersMergedEvent): Promise<void> => {
      if (handledMergeEvents.has(event)) return
      handledMergeEvents.add(event)
      await this.handleIdentityUsersMerged(event)
    }
    const stopIdentityEventHook = this.serviceCtx.on(IDENTITY_USERS_MERGED_EVENT, (event) =>
      runDedupedMergeHandler(event),
    )
    let stopDirectIdentityMergeHook: Disposable | null = null
    const bindDirectIdentityHook = (identityCandidate: unknown): void => {
      stopDirectIdentityMergeHook?.()
      stopDirectIdentityMergeHook = null
      const seam = identityCandidate as
        | {
            onUsersMerged?(
              listener: (event: IdentityUsersMergedEvent) => Promise<void>,
              name?: string,
            ): Disposable
          }
        | undefined
      if (typeof seam?.onUsersMerged === 'function') {
        stopDirectIdentityMergeHook = seam.onUsersMerged(
          runDedupedMergeHandler,
          IDENTITY_MERGE_LISTENER_NAME,
        )
      }
    }
    bindDirectIdentityHook(this.serviceCtx.get(IDENTITY_SERVICE_KEY, true))
    const stopIdentityServiceWatch = this.serviceCtx.on(
      INTERNAL_SERVICE_EVENT,
      (serviceName, value) => {
        if (serviceName === IDENTITY_SERVICE_KEY) {
          bindDirectIdentityHook(value)
        }
      },
    )
    return () => {
      stopIdentityServiceWatch()
      stopDirectIdentityMergeHook?.()
      stopDirectIdentityMergeHook = null
      stopIdentityEventHook()
    }
  }

  private bindToolCapabilityAuditHook(logger: ReturnType<Context['logger']>): Disposable {
    return this.toolRegistry.onChange((event) => {
      if (
        event.kind !== TOOL_REGISTRY_ADDED_KIND ||
        event.metadata.requiredCapabilities.length === 0
      ) {
        return
      }
      const known = this.readRegisteredPermissionCapabilities()
      if (known === null) return
      const missing = event.metadata.requiredCapabilities.filter((cap) => !known.has(cap))
      if (missing.length > 0) {
        logger.warn(
          { toolName: event.metadata.name, missingCapabilities: missing },
          'registered agent tool requires unregistered permission capabilities (will fail closed at execution)',
        )
      }
    })
  }

  private async applyContextContributors(
    stepCtx: AgentStepContext,
    logger: ReturnType<Context['logger']>,
  ): Promise<void> {
    if (this.contextContributors.size === 0) return
    const isMemoryDisabled = stepCtx.metadata?.[ENABLE_MEMORY_METADATA_KEY] === false
    const ordered = [...this.contextContributors.values()].sort(
      (left, right) =>
        (left.priority ?? DEFAULT_CONTEXT_CONTRIBUTOR_PRIORITY) -
        (right.priority ?? DEFAULT_CONTEXT_CONTRIBUTOR_PRIORITY),
    )
    for (const contributor of ordered) {
      if (stepCtx.signal.aborted) return
      if (isMemoryDisabled && isMemoryContributor(contributor)) continue
      try {
        const contribution = await contributor.contribute(stepCtx)
        appendNonEmptyPromptSections(stepCtx.systemSections, contribution)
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

    await this.serviceCtx.db.transaction(async (trx) => {
      for (const pair of event.mergedPairs) {
        if (pair.fromUserId === pair.toUserId) continue
        const sessionUpdate = await trx
          .updateTable('agent_sessions')
          .set({ owner_user_id: pair.toUserId, updated_at: now })
          .where('owner_user_id', '=', pair.fromUserId)
          .executeTakeFirst()
        migratedSessions += Number(sessionUpdate.numUpdatedRows)
      }
    })

    if (migratedSessions > 0) {
      this.serviceCtx.logger(AGENT_LOGGER_SCOPE).info(
        {
          fromPlatform: event.fromPlatform,
          toPlatform: event.toPlatform,
          pairCount: event.mergedPairs.length,
          migratedSessions,
        },
        'rebound agent sessions after identity merge',
      )
    }
  }

  private async stopRuntimeSubsystems(started: StartedSubsystemsHandle): Promise<void> {
    started.stopIdentityMergeHook()
    started.stopMaintenanceTimers()
    started.stopApprovalSweeper()
    for (const disposeTool of [...started.builtinToolDisposables].reverse()) {
      disposeTool()
    }
    const graceMs = this.readLoopConfig().shutdownGraceMs
    await waitWithGraceTimeout([...this.activeMaintenanceTasks], graceMs)
    await this.options.sandboxBackend?.killAllActiveProcesses?.(graceMs)
  }

  private startSpillMaintenance(
    runtime: ActiveAgentRuntime,
    logger: ReturnType<Context['logger']>,
  ): Disposable {
    const spillIntervalMs = normalizeMaintenanceIntervalMs(
      this.options.spillCleanupIntervalMs,
      DEFAULT_SPILL_CLEANUP_INTERVAL_MS,
    )
    return startUnrefIntervalTask(
      spillIntervalMs,
      () => this.runScheduledSpillCleanup(runtime, logger),
      (task) => this.trackMaintenanceTask(task),
    )
  }

  private trackMaintenanceTask(task: Promise<void>): void {
    const tracked = task.finally(() => {
      this.activeMaintenanceTasks.delete(tracked)
    })
    this.activeMaintenanceTasks.add(tracked)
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

  /**
   * Resolve the effective model ID for a session or turn, self-healing an omitted
   * model when the fallback model's provider is offline while another provider is registered.
   */
  private resolveEffectiveModelId(
    explicitModelId: string | undefined,
    fallbackModelId: string,
  ): string {
    const trimmedExplicit = explicitModelId?.trim()
    if (trimmedExplicit !== undefined && trimmedExplicit.length > 0) {
      return trimmedExplicit
    }
    if (this.serviceCtx.llm.getModelInfo(fallbackModelId) !== undefined) {
      return fallbackModelId
    }
    return this.serviceCtx.llm.listModels()[0]?.id ?? fallbackModelId
  }

  private async persistSessionModelIfChanged(
    session: AgentSessionRecord,
    effectiveModelId: string,
  ): Promise<AgentSessionRecord> {
    if (effectiveModelId === session.modelId) {
      return session
    }
    await this.requireActiveRuntime().appender.updateSessionModel(session.id, effectiveModelId)
    return Object.freeze({ ...session, modelId: effectiveModelId })
  }

  private async admitTurnSubmission(
    input: SubmitTurnInput,
    flags?: TurnAdmissionFlags,
  ): Promise<TurnHandle> {
    const fetchedSession = await this.requireMutableSession(input.sessionId)
    if (input.signal?.aborted) {
      throw createAbortReasonError(extractSignalAbortReason(input.signal))
    }

    const runtime = this.requireActiveRuntime()
    const effectiveExecutionMode = await this.reconcileSessionPlanAndMode(
      runtime.appender,
      fetchedSession.id,
      input.executionMode,
      flags,
    )
    const effectiveModelId = this.resolveEffectiveModelId(input.modelId, fetchedSession.modelId)
    const seedTurnId = generateUuidV7(this.now())
    await this.seedInitialSessionTitle(
      runtime.appender,
      fetchedSession.id,
      input.content,
      seedTurnId,
    )

    const normalizedInput: AdmittedTurnInput = {
      ...input,
      ...(effectiveExecutionMode !== undefined ? { executionMode: effectiveExecutionMode } : {}),
      modelId: effectiveModelId,
      metadata: mergeTurnMetadata(input.metadata, input.isMemoryEnabled),
    }

    const activeTurn = this.activeTurnsBySession.get(input.sessionId)
    if (activeTurn) {
      return this.enqueueWhileSessionBusy(fetchedSession, normalizedInput, activeTurn)
    }

    if (await this.isSessionAwaitingRehydratedApproval(runtime, fetchedSession)) {
      return this.enqueueWhileAwaitingRehydratedApproval(fetchedSession, normalizedInput)
    }

    const loopConfig = this.readLoopConfig()
    if (this.activeTurnsBySession.size >= loopConfig.maxConcurrentTurns) {
      return this.enqueueForConcurrencyLimit(fetchedSession, normalizedInput, loopConfig)
    }

    const pendingQueues = await runtime.inbox.listPending(fetchedSession.id)
    if (pendingQueues.steer.length > 0 || pendingQueues.followup.length > 0) {
      return this.enqueueBehindPendingInboxItems(fetchedSession, normalizedInput, loopConfig)
    }

    const session = await this.persistSessionModelIfChanged(fetchedSession, effectiveModelId)
    return this.launchTurn({
      session,
      turnId: seedTurnId,
      content: normalizedInput.content,
      principal: normalizedInput.principal,
      modelId: effectiveModelId,
      systemSections: normalizedInput.systemSections,
      metadata: normalizedInput.metadata,
      filterContext: normalizedInput.filterContext,
      externalSignal: normalizedInput.signal,
      ...pickTurnExecutionTuning(normalizedInput),
    })
  }

  private async reconcileSessionPlanAndMode(
    appender: EventAppender,
    sessionId: string,
    requestedMode: TurnExecutionMode | undefined,
    flags?: TurnAdmissionFlags,
  ): Promise<TurnExecutionMode | undefined> {
    const nowMs = this.now()
    const attributionTurnId = generateUuidV7(nowMs)
    if (!flags?.shouldSkipPendingPlanSupersede) {
      await supersedePendingSessionPlans(appender, sessionId, attributionTurnId, nowMs)
    }

    const modeEvents = await appender.loadEventsByTypes(sessionId, PLAN_AND_MODE_EVENT_TYPES)
    const lastRecordedMode = resolveLatestExecutionModeFromEvents(modeEvents)
    if (requestedMode === undefined) {
      return lastRecordedMode
    }

    const effectivePreviousMode = lastRecordedMode ?? TurnExecutionMode.DEFAULT
    if (!flags?.shouldSkipModeChangedEvent && requestedMode !== effectivePreviousMode) {
      const modePayload: SessionModeChangedPayload = {
        executionMode: requestedMode,
        source: SessionModeChangeSource.USER,
      }
      await appender.append({
        sessionId,
        turnId: attributionTurnId,
        stepId: null,
        type: AgentEventType.SESSION_MODE_CHANGED,
        surface: EventSurface.APPEND,
        payload: modePayload as unknown as Readonly<Record<string, unknown>>,
        createdAt: nowMs,
      })
      this.emitModeChangedEvent({
        sessionId,
        turnId: attributionTurnId,
        ...modePayload,
      })
    }
    return requestedMode
  }

  private async enqueueFollowupAndRegisterWaiter(
    fetchedSession: AgentSessionRecord,
    input: AdmittedTurnInput,
  ): Promise<TurnHandle> {
    const { inbox } = this.requireActiveRuntime()
    const enqueued = await inbox.enqueue(buildEnqueueInboxInput(input, InboxMode.FOLLOWUP, null))
    await this.persistSessionModelIfChanged(fetchedSession, input.modelId)
    return this.registerFollowupWaiterHandle(fetchedSession.id, enqueued.item, input.signal)
  }

  private async enqueueBehindPendingInboxItems(
    fetchedSession: AgentSessionRecord,
    input: AdmittedTurnInput,
    loopConfig: AgentLoopConfig,
  ): Promise<TurnHandle> {
    await this.assertPerSessionQueueCapacity(fetchedSession.id, loopConfig)
    const handle = await this.enqueueFollowupAndRegisterWaiter(fetchedSession, input)
    // Preserve persisted seq FIFO order so earlier pending items (e.g. subagent results) run first.
    this.scheduleFollowupDrain(fetchedSession.id)
    return handle
  }

  private async requireMutableSession(sessionId: string): Promise<AgentSessionRecord> {
    const { appender } = this.requireActiveRuntime()
    const session = await appender.getSession(sessionId)
    if (!session) {
      throw createSessionNotFoundError(sessionId)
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
    fetchedSession: AgentSessionRecord,
    input: AdmittedTurnInput,
    activeTurn: ActiveTurnEntry,
  ): Promise<TurnHandle> {
    const requestedMode = input.inboxMode ?? InboxMode.FOLLOWUP
    const { mode: effectiveMode } = resolveEffectiveInboxMode(
      requestedMode,
      input.principal,
      activeTurn.principal,
    )
    if (effectiveMode === InboxMode.FOLLOWUP) {
      await this.assertPerSessionQueueCapacity(input.sessionId, this.readLoopConfig())
    }
    const { inbox } = this.requireActiveRuntime()
    const enqueued = await inbox.enqueue(
      buildEnqueueInboxInput(input, requestedMode, activeTurn.principal, activeTurn.turnId),
    )
    await this.persistSessionModelIfChanged(fetchedSession, input.modelId)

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
    fetchedSession: AgentSessionRecord,
    input: AdmittedTurnInput,
  ): Promise<TurnHandle> {
    await this.assertPerSessionQueueCapacity(input.sessionId, this.readLoopConfig())
    return this.enqueueFollowupAndRegisterWaiter(fetchedSession, input)
  }

  private async enqueueForConcurrencyLimit(
    fetchedSession: AgentSessionRecord,
    input: AdmittedTurnInput,
    loopConfig: AgentLoopConfig,
  ): Promise<TurnHandle> {
    await this.assertPerSessionQueueCapacity(input.sessionId, loopConfig)
    // Reserve the waiting slot synchronously BEFORE awaiting inbox persistence to prevent
    // concurrent cross-session Promise.all admissions from overshooting maxQueuedSessions.
    const hasReservedSlot = this.reserveWaitingSessionSlot(
      input.sessionId,
      loopConfig.maxConcurrentTurns,
      loopConfig.maxQueuedSessions,
    )

    try {
      return await this.enqueueFollowupAndRegisterWaiter(fetchedSession, input)
    } catch (error: unknown) {
      if (hasReservedSlot) {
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

  private countActiveFollowupWaiters(sessionId: string): number {
    let activeCount = 0
    for (const waiter of this.followupWaiters.values()) {
      if (waiter.sessionId === sessionId && !waiter.isCancelled) {
        activeCount += 1
      }
    }
    return activeCount
  }

  private pruneWaitingSessionIfEmpty(sessionId: string): void {
    if (this.countActiveFollowupWaiters(sessionId) > 0) {
      return
    }
    const index = this.waitingSessionQueue.indexOf(sessionId)
    if (index >= 0) {
      this.waitingSessionQueue.splice(index, 1)
    }
  }

  private registerFollowupWaiterHandle(
    sessionId: string,
    pendingItem: PendingInboxItem,
    externalSignal?: AbortSignal,
  ): TurnHandle {
    let resolveOutcome!: (outcome: TurnOutcome) => void
    const promise = new Promise<TurnOutcome>((resolve) => {
      resolveOutcome = resolve
    })
    const onExternalAbort = (): void => {
      if (!externalSignal) return
      void this.cancelTurn(pendingItem.inboxId, extractSignalAbortReason(externalSignal))
    }
    const detachSignalListener = (): void => {
      externalSignal?.removeEventListener(ABORT_EVENT_NAME, onExternalAbort)
    }
    const waiter: FollowupWaiter = {
      inboxId: pendingItem.inboxId,
      sessionId,
      promise,
      resolve: resolveOutcome,
      externalSignal,
      detachSignalListener,
      isCancelled: false,
    }
    this.followupWaiters.set(pendingItem.inboxId, waiter)

    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort()
      } else {
        externalSignal.addEventListener(ABORT_EVENT_NAME, onExternalAbort, { once: true })
      }
    }

    return Object.freeze({
      turnId: pendingItem.inboxId,
      sessionId,
      queued: true,
      inboxMode: InboxMode.FOLLOWUP,
      done: promise,
      cancel: async (reason?: string) => {
        await this.cancelTurn(pendingItem.inboxId, reason)
      },
    })
  }

  private launchTurn(
    params: {
      readonly session: AgentSessionRecord
      readonly turnId: string
      readonly content: SubmitTurnInput['content']
      readonly principal: PrincipalRef
      readonly modelId: string
      readonly systemSections?: readonly string[]
      readonly metadata?: Readonly<Record<string, unknown>>
      readonly filterContext?: ToolFilterContext
      readonly externalSignal?: AbortSignal
      readonly waiter?: FollowupWaiter
    } & TurnExecutionTuning,
  ): TurnHandle {
    const abortController = new AbortController()
    const combinedSignal = params.externalSignal
      ? AbortSignal.any([abortController.signal, params.externalSignal])
      : abortController.signal
    const { activeEntry, resolveDone } = this.registerActiveTurn(params, abortController)
    const machine = this.createTurnMachine(params, combinedSignal, activeEntry)

    void machine.run().then(async (outcome) => {
      this.activeTurnsBySession.delete(params.session.id)
      this.activeTurnsById.delete(params.turnId)
      if (outcome.finalPhase === TurnPhase.COMPLETED) {
        this.maybeScheduleAutoTitleSummary({
          sessionId: params.session.id,
          turnId: params.turnId,
          modelId: params.modelId,
          userContent: params.content,
          assistantText: outcome.finalText,
        })
      }
      if (this.activeTurnsBySession.size === 0 && this.attachedMcpProvider !== null) {
        await this.attachedMcpProvider.notifyTurnBoundary().catch(() => {})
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
      readonly filterContext?: ToolFilterContext
      readonly allowedTools?: readonly string[]
      readonly workingDirectory?: string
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
      filterContext: params.filterContext,
      allowedTools: params.allowedTools,
      workingDirectory: params.workingDirectory,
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
      readonly filterContext?: ToolFilterContext
    } & TurnExecutionTuning,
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
      mcpManager: this.attachedMcpProvider ?? undefined,
      profileRegistry: this.profileRegistry,
      getMemoryService: () => this.memory,
      isMemoryEnabled: params.metadata?.[ENABLE_MEMORY_METADATA_KEY] !== false,
      defaultContextWindow: this.options.defaultContextWindow,
      sessionId: params.session.id,
      turnId: params.turnId,
      modelId: params.modelId,
      initialContent: params.content,
      principal: params.principal,
      signal,
      systemSections: params.systemSections,
      metadata: params.metadata,
      filterContext: params.filterContext,
      ...pickTurnExecutionTuning(params),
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
    const runtime = this.activeRuntime
    if (!runtime || runtime.appender.isClosed || !this.canStartTurnForSession(sessionId)) {
      return null
    }
    const session = await runtime.appender.getSession(sessionId)
    if (
      !session ||
      session.status === AgentSessionStatus.ARCHIVED ||
      (await this.isSessionAwaitingRehydratedApproval(runtime, session))
    ) {
      return null
    }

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
      const pendingItem = await inbox.dequeueNextAny(session.id, {})
      if (!pendingItem) {
        this.pruneWaitingSessionIfEmpty(session.id)
        return null
      }

      const waiter = this.claimFollowupWaiter(pendingItem.inboxId)
      this.pruneWaitingSessionIfEmpty(session.id)
      if (waiter && (waiter.isCancelled || waiter.externalSignal?.aborted)) {
        continue
      }

      return this.launchTurn({
        session,
        turnId: pendingItem.inboxId,
        content: pendingItem.content,
        principal: pendingItem.principal,
        modelId: this.resolveEffectiveModelId(pendingItem.modelId, session.modelId),
        systemSections: pendingItem.systemSections,
        metadata: pendingItem.metadata,
        filterContext: pendingItem.filterContext,
        externalSignal: waiter?.externalSignal,
        waiter,
        ...pickTurnExecutionTuning(pendingItem),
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
    await this.commitRehydrationBatch(runtime, ticket.sessionId, eventsToAppend, () =>
      buildRehydratedApprovalCompletedEvent({
        sessionId: ticket.sessionId,
        turnId: ticket.turnId,
        approvalId: ticket.id,
        toolCallId: ticket.toolCallId,
        createdAt: this.now(),
      }),
    )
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
      const message = formatErrorMessage(error)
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
      return redactToolExecutionResult(rawFailure, this.redactor)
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

    await this.commitRehydrationBatch(runtime, ticket.sessionId, eventsToAppend, () =>
      buildRehydratedApprovalAbortedEvent(failureInput),
    )
  }

  private async commitRehydrationBatch(
    runtime: ActiveAgentRuntime,
    sessionId: string,
    eventsToAppend: AppendEventInput[],
    buildTerminalEvent: () => AppendEventInput,
  ): Promise<void> {
    const hasRemainingPending = await this.hasRemainingPendingApprovals(runtime, sessionId)
    if (!hasRemainingPending) {
      eventsToAppend.push(buildTerminalEvent())
    }
    await runtime.appender.appendBatchInSession(sessionId, eventsToAppend, {
      nextSessionStatus: hasRemainingPending
        ? AgentSessionStatus.WAITING_APPROVAL
        : AgentSessionStatus.IDLE,
    })
    if (!hasRemainingPending) {
      this.scheduleFollowupDrain(sessionId)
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

  private async assertPerSessionQueueCapacity(
    sessionId: string,
    loopConfig: AgentLoopConfig,
  ): Promise<void> {
    const inMemoryWaiterCount = this.countActiveFollowupWaiters(sessionId)
    const persistedPending = await this.requireActiveRuntime().inbox.listPending(sessionId)
    const queuedCount = Math.max(inMemoryWaiterCount, persistedPending.followup.length)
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
          reason: RECOVERY_EXPIRED_APPROVAL_REASON,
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
