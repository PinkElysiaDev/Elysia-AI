import { AgentSessionStatus } from '@elysia-ai/database'
import {
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  type PageResult,
  Service,
} from '@elysia-ai/kernel'
import { EMPTY_TOKEN_USAGE_BUCKETS, type LlmToolDefinition } from '../llm/types.ts'
import { PromptComposer } from '../prompt/composer.ts'
import { deriveMessages } from '../session/projection.ts'
import { recoverCrashedSessions } from '../session/recovery.ts'
import { EventAppender, generateUuidV7 } from '../session/store.ts'
import {
  type AgentEventRecord,
  type AgentSessionRecord,
  type CrashRecoveryReport,
  type PrincipalRef,
  SessionErrorCode,
} from '../session/types.ts'
import { BasicToolPipeline } from '../tools/pipeline-basic.ts'
import { createToolRegistry, type ToolRegistry } from '../tools/registry.ts'
import type { SandboxMode, ToolEntry, ToolEntryMetadata, ToolListFilter } from '../tools/types.ts'
import { createDurableInbox, type DurableInbox, KeyedSerialLock } from './inbox.ts'
import { TurnMachine } from './turn-machine.ts'
import {
  type ActiveTurnSnapshot,
  AgentErrorCode,
  type AgentLoopConfig,
  AgentLoopConfigSchema,
  type AgentServiceApi,
  type AgentThreadView,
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
const DEFAULT_SHUTDOWN_ABORT_REASON = 'service_shutdown'
const DEFAULT_MANUAL_CANCEL_REASON = 'turn_cancelled'
const SESSION_ARCHIVED_CANCEL_REASON = 'session_archived'
const ABORT_EVENT_NAME = 'abort' as const

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_CLIENT_CLOSED = 499
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

/**
 * Optional configuration overrides accepted by {@link AgentService}.
 */
export interface AgentServiceOptions {
  /** Optional partial loop budget overrides merged over live `ctx.config.agent` defaults. */
  readonly loopConfig?: Partial<AgentLoopConfig>
  /** Optional default sandbox mode reported in tool execution contexts. */
  readonly sandboxMode?: SandboxMode
  /** Optional workspace root forwarded to `ToolEntry.resolveInput`. */
  readonly workspaceRoot?: string
  /** Optional custom {@link PromptComposer} instance. */
  readonly promptComposer?: PromptComposer
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface ActiveAgentRuntime {
  readonly appender: EventAppender
  readonly inbox: DurableInbox
  readonly pipeline: BasicToolPipeline
}

interface ActiveTurnEntry {
  readonly turnId: string
  readonly sessionId: string
  readonly principal: PrincipalRef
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

/**
 * Core L3 platform-agnostic Agent service (`ctx.agent`).
 *
 * Manages persisted sessions, startup conservative crash recovery, Durable Inbox queuing,
 * concurrent 8-phase {@link TurnMachine} execution, and caller-scoped Zod tool registration.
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
  private recoveryReport: CrashRecoveryReport | null = null
  private isAcceptingTurns = false

  private readonly activeTurnsBySession = new Map<string, ActiveTurnEntry>()
  private readonly activeTurnsById = new Map<string, ActiveTurnEntry>()
  private readonly followupWaiters = new Map<string, FollowupWaiter>()
  private readonly waitingSessionQueue: string[] = []
  private readonly archivingSessions = new Set<string>()
  private readonly sessionAdmissionLocks = new KeyedSerialLock()
  private readonly pendingDispatchTasks = new Set<Promise<void>>()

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
    this.toolRegistry = createToolRegistry()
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

  /**
   * Initialize `EventAppender`, `DurableInbox`, `BasicToolPipeline`, run startup crash recovery,
   * and register deterministic single-generator LIFO teardown via `ctx.effect`.
   *
   * LIFO teardown guarantees:
   * 1) Close ingress gate & cancel unstarted queued followups;
   * 2) Abort all active Turns and drain until terminal events persist;
   * 3) Clear tool registry and flush/close `EventAppender`.
   */
  async [Service.init](): Promise<void> {
    const self = this
    await this.serviceCtx.effect(async function* () {
      const runtime = self.createActiveRuntime()
      self.activeRuntime = runtime
      yield async () => {
        self.toolRegistry.clear()
        await runtime.appender.flushAndClose()
        self.activeRuntime = null
      }

      yield async () => {
        await self.abortAllTurnsAndDrain()
      }

      self.recoveryReport = await recoverCrashedSessions({
        db: self.serviceCtx.db,
        appender: runtime.appender,
        logger: self.serviceCtx.logger(AGENT_LOGGER_SCOPE),
        now: self.now,
      })

      self.isAcceptingTurns = true
      yield () => {
        self.isAcceptingTurns = false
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
        await this.cancelSessionQueuedWaitersLocked(sessionId, SESSION_ARCHIVED_CANCEL_REASON)
        const activeTurn = this.activeTurnsBySession.get(sessionId)
        if (activeTurn) {
          activeTurn.abortController.abort(createAbortReasonError(SESSION_ARCHIVED_CANCEL_REASON))
          await activeTurn.done
        }
        await appender.archiveSession(sessionId)
      })
    } finally {
      this.archivingSessions.delete(sessionId)
    }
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

  private createActiveRuntime(): ActiveAgentRuntime {
    const appender = new EventAppender({
      db: this.serviceCtx.db,
      ctx: this.serviceCtx,
      now: this.now,
    })
    const inbox = createDurableInbox({
      appender,
      logger: this.serviceCtx.logger(AGENT_LOGGER_SCOPE),
      now: this.now,
    })
    const loopConfig = this.readLoopConfig()
    const pipeline = new BasicToolPipeline(this.serviceCtx, this.toolRegistry, {
      defaultToolTimeoutMs: loopConfig.defaultToolTimeoutMs,
      maxParallelToolsPerStep: loopConfig.maxParallelToolsPerStep,
      sandboxMode: this.options.sandboxMode,
      workspaceRoot: this.options.workspaceRoot,
    })
    return { appender, inbox, pipeline }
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
    const { inbox } = this.requireActiveRuntime()
    const enqueued = await inbox.enqueue({
      sessionId: input.sessionId,
      content: input.content,
      principal: input.principal,
      requestedMode: input.inboxMode ?? InboxMode.FOLLOWUP,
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

  private async enqueueForConcurrencyLimit(
    input: SubmitTurnInput,
    loopConfig: AgentLoopConfig,
  ): Promise<TurnHandle> {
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

    void machine.run().then((outcome) => {
      this.activeTurnsBySession.delete(params.session.id)
      this.activeTurnsById.delete(params.turnId)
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

  private async cancelSessionQueuedWaitersLocked(sessionId: string, reason: string): Promise<void> {
    const sessionWaiters = [...this.followupWaiters.values()].filter(
      (waiter) => waiter.sessionId === sessionId && !waiter.isCancelled,
    )
    for (const waiter of sessionWaiters) {
      await this.finalizeCancelledWaiterLocked(waiter, reason)
    }
    this.pruneWaitingSessionIfEmpty(sessionId)
  }

  private async abortAllTurnsAndDrain(): Promise<void> {
    const activeSnapshots = [...this.activeTurnsById.values()]
    for (const active of activeSnapshots) {
      active.abortController.abort(createAbortReasonError(DEFAULT_SHUTDOWN_ABORT_REASON))
    }

    const graceMs = this.readLoopConfig().shutdownGraceMs
    await waitWithGraceTimeout(
      activeSnapshots.map((entry) => entry.done),
      graceMs,
    )
    if (this.pendingDispatchTasks.size > 0) {
      await waitWithGraceTimeout([...this.pendingDispatchTasks], graceMs)
    }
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

  private readLoopConfig(): AgentLoopConfig {
    const globalAgent = this.serviceCtx.config.getSnapshot().data.agent
    return AgentLoopConfigSchema.parse({
      defaultModel: globalAgent.defaultModel,
      maxStepsPerTurn: globalAgent.maxStepsPerTurn,
      maxConcurrentTurns: globalAgent.maxConcurrentTurns,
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
