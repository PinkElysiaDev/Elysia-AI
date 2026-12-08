import { EventSurface, MemoryNamespaceType } from '@elysia-ai/database'
import { ElysiaError, ErrorDomain, isPlainRecord } from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  type ContentBlock,
  ContentBlockType,
  LlmMessageRole,
  type LlmServiceApi,
} from '../llm/types.ts'
import { KeyedSerialLock } from '../loop/inbox.ts'
import type { EventAppender } from '../session/store.ts'
import { type AgentEventRecord, AgentEventType } from '../session/types.ts'
import {
  type AgentMemoryEntry,
  formatScopedNamespaceId,
  GLOBAL_NAMESPACE_ID,
  MemoryCategory,
  MemoryScene,
  type MemoryService,
  MemoryVisibility,
  normalizeMemoryKeyText,
  type UpsertMemoryInput,
} from './service.ts'

/** Default debounce coalescing window merging rapid consecutive turns (5 seconds). */
export const DEFAULT_EXTRACTION_COALESCE_MS = 5_000

/** Minimum confidence required to persist an extracted candidate memory. */
export const DEFAULT_EXTRACTION_MIN_CONFIDENCE = 0.4

/** Maximum confidence permitted for memories extracted from low-trust group/channel chatter. */
export const DEFAULT_MAX_GROUP_CHATTER_CONFIDENCE = 0.65

/** Default maximum number of memories persisted from a single extraction batch. */
export const DEFAULT_MAX_CANDIDATES_PER_BATCH = 8

/** Default timeout waiting for in-flight extractions during teardown (5 seconds). */
export const DEFAULT_EXTRACTION_DRAIN_TIMEOUT_MS = 5_000

/** Default output token cap for the LLM memory extraction prompt. */
export const DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS = 1_024

const MIN_COALESCE_MS = 50
const MAX_COALESCE_MS = 60_000
const MIN_CONFIDENCE_BOUND = 0
const MAX_CONFIDENCE_BOUND = 1
const MIN_BATCH_CANDIDATES = 1
const MAX_BATCH_CANDIDATES = 32
const MAX_DIALOGUE_LINE_CHARS = 1_500
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

/** Error code thrown when extraction is invoked or dequeued after {@link MemoryExtractor.abortAndDrain}. */
export const EXTRACTOR_CLOSED_ERROR_CODE = 'AGENT_MEMORY_EXTRACTOR_CLOSED' as const

const EXTRACTION_SYSTEM_PROMPT =
  'Extract durable, high-signal facts, user preferences, or explicit channel/guild rules from the dialogue. ' +
  'Ignore greetings, filler, and transient noise. Return ONLY a JSON array of objects with fields: ' +
  '{ "namespaceType": "global"|"guild"|"channel"|"user", "category": "fact"|"preference"|"rule"|"summary"|"episode", ' +
  '"title": string, "content": string, "confidence": number (0..1), "visibility"?: "private"|"public" }.'

/**
 * Reason codes explaining why an extracted candidate memory was dropped by trust guardrails.
 */
export const ExtractionRejectionReason = {
  GLOBAL_ESCALATION_BLOCKED: 'global_escalation_blocked',
  NAMESPACE_NOT_AVAILABLE: 'namespace_not_available',
  LOW_CONFIDENCE: 'low_confidence',
  EMPTY_TEXT: 'empty_text',
  DUPLICATE_IN_BATCH: 'duplicate_in_batch',
} as const

/** Union of all valid {@link ExtractionRejectionReason} values. */
export type ExtractionRejectionReason =
  (typeof ExtractionRejectionReason)[keyof typeof ExtractionRejectionReason]

/**
 * Zod v4 configuration schema governing {@link MemoryExtractor} debouncing and trust boundaries.
 */
export const ExtractionConfigSchema = z
  .object({
    coalesceMs: z
      .number()
      .int()
      .min(MIN_COALESCE_MS)
      .max(MAX_COALESCE_MS)
      .default(DEFAULT_EXTRACTION_COALESCE_MS),
    minConfidence: z
      .number()
      .min(MIN_CONFIDENCE_BOUND)
      .max(MAX_CONFIDENCE_BOUND)
      .default(DEFAULT_EXTRACTION_MIN_CONFIDENCE),
    maxGroupChatterConfidence: z
      .number()
      .min(MIN_CONFIDENCE_BOUND)
      .max(MAX_CONFIDENCE_BOUND)
      .default(DEFAULT_MAX_GROUP_CHATTER_CONFIDENCE),
    maxCandidatesPerBatch: z
      .number()
      .int()
      .min(MIN_BATCH_CANDIDATES)
      .max(MAX_BATCH_CANDIDATES)
      .default(DEFAULT_MAX_CANDIDATES_PER_BATCH),
  })
  .strict()

/** Parsed extraction configuration inferred from {@link ExtractionConfigSchema}. */
export type ExtractionConfig = z.infer<typeof ExtractionConfigSchema>

const ExtractedCandidateSchema = z
  .object({
    namespaceType: z.enum([
      MemoryNamespaceType.GLOBAL,
      MemoryNamespaceType.GUILD,
      MemoryNamespaceType.CHANNEL,
      MemoryNamespaceType.USER,
    ]),
    category: z.enum([
      MemoryCategory.FACT,
      MemoryCategory.PREFERENCE,
      MemoryCategory.RULE,
      MemoryCategory.SUMMARY,
      MemoryCategory.EPISODE,
    ]),
    title: z.string(),
    content: z.string(),
    confidence: z.number(),
    visibility: z.enum([MemoryVisibility.PRIVATE, MemoryVisibility.PUBLIC]).optional(),
  })
  .strict()

const ExtractedCandidateListSchema = z.array(ExtractedCandidateSchema)

/**
 * Minimal logger interface accepted by {@link MemoryExtractor}.
 */
export interface ExtractionLogger {
  warn(details: unknown, message?: string): void
  debug?(details: unknown, message?: string): void
}

/**
 * Explicit session provenance attached to every extraction trigger for namespace routing.
 */
export interface ExtractionSessionContext {
  readonly sessionId: string
  readonly scene: MemoryScene
  readonly platform: string
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly userId?: string | null
  /** Only privileged/admin sessions may promote memories into the `global` namespace. */
  readonly isAdminSession?: boolean
  /** Allow explicit `visibility: 'public'` user memories when extracted from a DM (`false` default). */
  readonly shouldAllowPublicUserMemoryFromDirect?: boolean
}

/**
 * Candidate memory emitted by a {@link MemoryCandidateExtractorFn} prior to guardrail enforcement.
 */
export interface ExtractedMemoryCandidate {
  readonly namespaceType: MemoryNamespaceType
  readonly category: MemoryCategory
  readonly title: string
  readonly content: string
  readonly confidence: number
  readonly visibility?: MemoryVisibility
}

/**
 * Input passed to a {@link MemoryCandidateExtractorFn} containing only unextracted dialogue events.
 */
export interface MemoryCandidateExtractorInput {
  readonly context: ExtractionSessionContext
  readonly events: readonly AgentEventRecord[]
  readonly signal: AbortSignal
}

/**
 * Injectable asynchronous candidate extractor callback (LLM-backed or deterministic in tests).
 */
export type MemoryCandidateExtractorFn = (
  input: MemoryCandidateExtractorInput,
) => Promise<readonly ExtractedMemoryCandidate[]>

/**
 * Optional persistence seam for per-session `lastExtractedSeq` cursors.
 */
export interface ExtractionCursorStore {
  get(sessionId: string): Promise<number> | number
  set(sessionId: string, seq: number): Promise<void> | void
  clear?(): Promise<void> | void
}

/**
 * Rejected candidate audit record returned in {@link ExtractionRunResult.rejectedCandidates}.
 */
export interface RejectedMemoryCandidate {
  readonly candidate: ExtractedMemoryCandidate
  readonly reason: ExtractionRejectionReason
}

/**
 * Structured report returned by {@link MemoryExtractor.extractNow}.
 */
export interface ExtractionRunResult {
  readonly sessionId: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly processedEventCount: number
  readonly savedMemories: readonly AgentMemoryEntry[]
  readonly rejectedCandidates: readonly RejectedMemoryCandidate[]
  readonly isSkippedNoNewEvents: boolean
}

/**
 * Construction options for {@link MemoryExtractor}.
 */
export interface MemoryExtractorOptions {
  readonly appender: EventAppender
  readonly memoryService: MemoryService
  readonly extractCandidates: MemoryCandidateExtractorFn
  readonly config?: Partial<ExtractionConfig>
  readonly cursorStore?: ExtractionCursorStore
  readonly logger?: ExtractionLogger
}

interface PendingDebounceEntry {
  context: ExtractionSessionContext
  timer: ReturnType<typeof setTimeout>
  coalescedCount: number
}

function createInMemoryCursorStore(): ExtractionCursorStore {
  const cursors = new Map<string, number>()
  return {
    get(sessionId: string): number {
      return cursors.get(sessionId) ?? 0
    },
    set(sessionId: string, seq: number): void {
      cursors.set(sessionId, seq)
    },
    clear(): void {
      cursors.clear()
    },
  }
}

function isExtractableDialogueEvent(event: AgentEventRecord): boolean {
  if (event.ignorable === 1 || event.surface !== EventSurface.APPEND) {
    return false
  }
  return (
    event.type === AgentEventType.USER_MESSAGE || event.type === AgentEventType.ASSISTANT_MESSAGE
  )
}

function extractDialogueTextFromEvent(event: AgentEventRecord): string {
  const blocks = event.payload.content
  if (Array.isArray(blocks)) {
    const parts: string[] = []
    for (const block of blocks) {
      if (
        isPlainRecord(block) &&
        block.type === ContentBlockType.TEXT &&
        typeof block.text === 'string'
      ) {
        parts.push(block.text)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  return typeof event.payload.text === 'string' ? event.payload.text : ''
}

function formatDialogueTranscript(events: readonly AgentEventRecord[]): string {
  const lines: string[] = []
  for (const event of events) {
    const roleLabel = event.type === AgentEventType.USER_MESSAGE ? 'USER' : 'ASSISTANT'
    const text = extractDialogueTextFromEvent(event).trim()
    if (text.length === 0) continue
    const clamped =
      text.length > MAX_DIALOGUE_LINE_CHARS ? `${text.slice(0, MAX_DIALOGUE_LINE_CHARS)}...` : text
    lines.push(`[seq=${String(event.seq)}] ${roleLabel}: ${clamped}`)
  }
  return lines.join('\n')
}

function stripJsonCodeFence(rawText: string): string {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('```')) return trimmed
  const firstNewline = trimmed.indexOf('\n')
  const lastFence = trimmed.lastIndexOf('```')
  if (firstNewline === -1 || lastFence <= firstNewline) return trimmed
  return trimmed.slice(firstNewline + 1, lastFence).trim()
}

/**
 * Create a {@link MemoryCandidateExtractorFn} backed by `ctx.llm.complete()`.
 *
 * @param llm - Provider-neutral LLM service instance.
 * @param modelId - Canonical `<providerId>/<modelName>` model used for memory extraction.
 * @param maxOutputTokens - Optional output token ceiling (defaults to `1_024`).
 * @returns {@link MemoryCandidateExtractorFn} parsing structured JSON candidates with Zod v4.
 */
export function createLlmMemoryExtractor(
  llm: LlmServiceApi,
  modelId: string,
  maxOutputTokens: number = DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS,
): MemoryCandidateExtractorFn {
  return async (
    input: MemoryCandidateExtractorInput,
  ): Promise<readonly ExtractedMemoryCandidate[]> => {
    const transcript = formatDialogueTranscript(input.events)
    if (transcript.length === 0) return Object.freeze([])

    const sceneContextLine =
      `Scene: ${input.context.scene}, platform=${input.context.platform}, ` +
      `isAdmin=${String(input.context.isAdminSession === true)}`
    const response = await llm.complete({
      modelId,
      system: [EXTRACTION_SYSTEM_PROMPT],
      messages: [
        {
          role: LlmMessageRole.USER,
          content: [{ type: ContentBlockType.TEXT, text: `${sceneContextLine}\n\n${transcript}` }],
        },
      ],
      maxOutputTokens,
      signal: input.signal,
      metadata: { sessionId: input.context.sessionId },
    })

    const rawText = response.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    const cleaned = stripJsonCodeFence(rawText)
    const parsedJson: unknown = JSON.parse(cleaned)
    return Object.freeze(ExtractedCandidateListSchema.parse(parsedJson))
  }
}

function resolveCandidateNamespaceId(
  namespaceType: MemoryNamespaceType,
  context: ExtractionSessionContext,
):
  | { readonly isAllowed: true; readonly namespaceId: string }
  | { readonly isAllowed: false; readonly reason: ExtractionRejectionReason } {
  if (namespaceType === MemoryNamespaceType.GLOBAL) {
    if (context.isAdminSession !== true) {
      return { isAllowed: false, reason: ExtractionRejectionReason.GLOBAL_ESCALATION_BLOCKED }
    }
    return { isAllowed: true, namespaceId: GLOBAL_NAMESPACE_ID }
  }

  if (namespaceType === MemoryNamespaceType.GUILD) {
    if (
      context.scene === MemoryScene.DIRECT ||
      !context.guildId ||
      context.guildId.trim().length === 0
    ) {
      return { isAllowed: false, reason: ExtractionRejectionReason.NAMESPACE_NOT_AVAILABLE }
    }
    return {
      isAllowed: true,
      namespaceId: formatScopedNamespaceId(context.platform, context.guildId),
    }
  }

  if (namespaceType === MemoryNamespaceType.CHANNEL) {
    if (
      context.scene === MemoryScene.DIRECT ||
      !context.channelId ||
      context.channelId.trim().length === 0
    ) {
      return { isAllowed: false, reason: ExtractionRejectionReason.NAMESPACE_NOT_AVAILABLE }
    }
    return {
      isAllowed: true,
      namespaceId: formatScopedNamespaceId(context.platform, context.channelId),
    }
  }

  if (!context.userId || context.userId.trim().length === 0) {
    return { isAllowed: false, reason: ExtractionRejectionReason.NAMESPACE_NOT_AVAILABLE }
  }
  return { isAllowed: true, namespaceId: context.userId.trim() }
}

function resolveCandidateVisibility(
  namespaceType: MemoryNamespaceType,
  candidateVisibility: MemoryVisibility | undefined,
  context: ExtractionSessionContext,
): MemoryVisibility {
  if (namespaceType !== MemoryNamespaceType.USER) {
    return candidateVisibility === MemoryVisibility.PRIVATE
      ? MemoryVisibility.PRIVATE
      : MemoryVisibility.PUBLIC
  }
  if (context.scene === MemoryScene.DIRECT) {
    const canExposePublicFromDirect =
      candidateVisibility === MemoryVisibility.PUBLIC &&
      context.shouldAllowPublicUserMemoryFromDirect === true
    return canExposePublicFromDirect ? MemoryVisibility.PUBLIC : MemoryVisibility.PRIVATE
  }
  return candidateVisibility === MemoryVisibility.PRIVATE
    ? MemoryVisibility.PRIVATE
    : MemoryVisibility.PUBLIC
}

function clampCandidateConfidence(
  rawConfidence: number,
  context: ExtractionSessionContext,
  config: ExtractionConfig,
): number {
  const bounded = Math.min(MAX_CONFIDENCE_BOUND, Math.max(MIN_CONFIDENCE_BOUND, rawConfidence))
  const isUntrustedGroupChatter =
    (context.scene === MemoryScene.GROUP || context.scene === MemoryScene.CHANNEL) &&
    context.isAdminSession !== true
  return isUntrustedGroupChatter ? Math.min(bounded, config.maxGroupChatterConfidence) : bounded
}

function evaluateSingleCandidate(
  candidate: ExtractedMemoryCandidate,
  context: ExtractionSessionContext,
  config: ExtractionConfig,
  seenKeys: Set<string>,
):
  | { readonly isAccepted: true; readonly upsertInput: UpsertMemoryInput }
  | { readonly isAccepted: false; readonly reason: ExtractionRejectionReason } {
  const title = candidate.title.trim()
  const content = candidate.content.trim()
  if (title.length === 0 || content.length === 0) {
    return { isAccepted: false, reason: ExtractionRejectionReason.EMPTY_TEXT }
  }

  const routed = resolveCandidateNamespaceId(candidate.namespaceType, context)
  if (!routed.isAllowed) {
    return { isAccepted: false, reason: routed.reason }
  }

  if (!Number.isFinite(candidate.confidence) || candidate.confidence < config.minConfidence) {
    return { isAccepted: false, reason: ExtractionRejectionReason.LOW_CONFIDENCE }
  }

  const effectiveConfidence = clampCandidateConfidence(candidate.confidence, context, config)
  const visibility = resolveCandidateVisibility(
    candidate.namespaceType,
    candidate.visibility,
    context,
  )
  const dedupeKey = `${candidate.namespaceType}:${routed.namespaceId}:${candidate.category}:${visibility}:${normalizeMemoryKeyText(title)}`
  if (seenKeys.has(dedupeKey)) {
    return { isAccepted: false, reason: ExtractionRejectionReason.DUPLICATE_IN_BATCH }
  }

  seenKeys.add(dedupeKey)
  return {
    isAccepted: true,
    upsertInput: {
      namespaceType: candidate.namespaceType,
      namespaceId: routed.namespaceId,
      category: candidate.category,
      title,
      content,
      visibility,
      confidence: effectiveConfidence,
      sourceSessionId: context.sessionId,
    },
  }
}

/**
 * Validate, route, and sanitize candidate memories against namespace isolation,
 * anti-escalation, and group-chatter confidence-cap guardrails.
 *
 * @param candidates - Raw candidates emitted by an extractor.
 * @param context - Explicit provenance context of the source session.
 * @param config - Effective extraction trust configuration.
 * @returns Partitioned accepted upsert inputs and rejected audit records.
 */
export function routeExtractedCandidates(
  candidates: readonly ExtractedMemoryCandidate[],
  context: ExtractionSessionContext,
  config: ExtractionConfig,
): {
  readonly accepted: readonly UpsertMemoryInput[]
  readonly rejected: readonly RejectedMemoryCandidate[]
} {
  const accepted: UpsertMemoryInput[] = []
  const rejected: RejectedMemoryCandidate[] = []
  const seenKeys = new Set<string>()

  for (const candidate of candidates) {
    const decision = evaluateSingleCandidate(candidate, context, config, seenKeys)
    if (!decision.isAccepted) {
      rejected.push({ candidate, reason: decision.reason })
      continue
    }
    accepted.push(decision.upsertInput)
    if (accepted.length >= config.maxCandidatesPerBatch) break
  }

  return { accepted: Object.freeze(accepted), rejected: Object.freeze(rejected) }
}

/**
 * Post-turn coalescing asynchronous memory extractor maintaining per-session extraction cursors
 * (`lastExtractedSeq`), strict namespace routing, and graceful teardown draining.
 *
 * Advances `lastExtractedSeq` strictly after all accepted memories persist cleanly to
 * `agent_memories`, ensuring failed runs retry idempotently without losing dialogue history.
 */
export class MemoryExtractor {
  readonly #appender: EventAppender
  readonly #memoryService: MemoryService
  readonly #extractCandidates: MemoryCandidateExtractorFn
  readonly #config: ExtractionConfig
  readonly #cursorStore: ExtractionCursorStore
  readonly #isInternalCursorStore: boolean
  readonly #logger: ExtractionLogger | undefined
  readonly #sessionLocks = new KeyedSerialLock()
  readonly #pendingDebounces = new Map<string, PendingDebounceEntry>()
  readonly #inFlightControllers = new Set<AbortController>()
  readonly #inFlightTasks = new Set<Promise<unknown>>()
  #isClosed = false

  /**
   * Construct a {@link MemoryExtractor}.
   *
   * @param options - Event store, memory service, extractor callback, config, cursor store, and logger.
   */
  constructor(options: MemoryExtractorOptions) {
    this.#appender = options.appender
    this.#memoryService = options.memoryService
    this.#extractCandidates = options.extractCandidates
    this.#config = ExtractionConfigSchema.parse(options.config ?? {})
    this.#isInternalCursorStore = options.cursorStore === undefined
    this.#cursorStore = options.cursorStore ?? createInMemoryCursorStore()
    this.#logger = options.logger
  }

  /** Whether {@link abortAndDrain} has permanently stopped this extractor. */
  get isClosed(): boolean {
    return this.#isClosed
  }

  /**
   * Read the last successfully persisted extraction cursor sequence for `sessionId`.
   *
   * @param sessionId - Target Agent session identifier.
   * @returns Committed `lastExtractedSeq` (`0` if never extracted).
   */
  async getCursor(sessionId: string): Promise<number> {
    return await this.#cursorStore.get(sessionId)
  }

  /**
   * Schedule a debounced coalesced extraction for `context.sessionId`.
   *
   * Repeated calls within `coalesceMs` reset the session's timer and merge multiple completed
   * turns into a single background extraction run. No-ops once {@link abortAndDrain} is invoked.
   *
   * @param context - Explicit provenance context identifying scene and namespace coordinates.
   */
  schedule(context: ExtractionSessionContext): void {
    if (this.#isClosed) return
    const existing = this.#pendingDebounces.get(context.sessionId)
    if (existing) {
      clearTimeout(existing.timer)
      existing.context = context
      existing.coalescedCount += 1
      existing.timer = this.#createDebounceTimer(context.sessionId)
      return
    }

    this.#pendingDebounces.set(context.sessionId, {
      context,
      timer: this.#createDebounceTimer(context.sessionId),
      coalescedCount: 1,
    })
  }

  /**
   * Immediately execute extraction for all unextracted events (`seq > lastExtractedSeq`)
   * in `context.sessionId`, advancing the cursor strictly after all upserts commit.
   *
   * @param context - Explicit provenance context identifying scene and namespace coordinates.
   * @param externalSignal - Optional external cancellation signal.
   * @returns Frozen {@link ExtractionRunResult}.
   */
  async extractNow(
    context: ExtractionSessionContext,
    externalSignal?: AbortSignal,
  ): Promise<ExtractionRunResult> {
    this.#assertOpen(context.sessionId)
    this.#clearPendingDebounce(context.sessionId)
    const runPromise = this.#sessionLocks.runExclusive(context.sessionId, () =>
      this.#runLockedExtraction(context, externalSignal),
    )
    return this.#trackInFlightTask(runPromise)
  }

  /**
   * Immediately flush either one pending debounced session or all currently queued sessions.
   *
   * @param sessionId - Optional specific session to flush; flushes all queued sessions if omitted.
   * @returns Settled extraction results for flushed sessions.
   */
  async flush(sessionId?: string): Promise<readonly ExtractionRunResult[]> {
    const entries: ExtractionSessionContext[] = []
    if (sessionId !== undefined) {
      const pending = this.#pendingDebounces.get(sessionId)
      if (pending) {
        this.#clearPendingDebounce(sessionId)
        entries.push(pending.context)
      }
    } else {
      for (const [pendingSessionId, pending] of [...this.#pendingDebounces.entries()]) {
        this.#clearPendingDebounce(pendingSessionId)
        entries.push(pending.context)
      }
    }

    const results = await Promise.all(entries.map((context) => this.extractNow(context)))
    return Object.freeze(results)
  }

  /**
   * Stop scheduling new extractions, cancel pending timers, abort active LLM extraction calls,
   * wait up to `timeoutMs` for running tasks to settle, and clear transient cursor caches.
   *
   * @param timeoutMs - Maximum milliseconds to wait for in-flight tasks (defaults to `5_000`).
   */
  async abortAndDrain(timeoutMs: number = DEFAULT_EXTRACTION_DRAIN_TIMEOUT_MS): Promise<void> {
    this.#isClosed = true
    for (const pending of this.#pendingDebounces.values()) {
      clearTimeout(pending.timer)
    }
    this.#pendingDebounces.clear()

    for (const controller of this.#inFlightControllers) {
      controller.abort()
    }

    if (this.#inFlightTasks.size > 0) {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined
      const drainPromise = Promise.allSettled([...this.#inFlightTasks])
      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, Math.max(0, timeoutMs))
        timeoutHandle.unref?.()
      })
      try {
        await Promise.race([drainPromise, timeoutPromise])
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
      }
    }

    if (this.#isInternalCursorStore) {
      await this.#cursorStore.clear?.()
    }
  }

  #assertOpen(sessionId: string): void {
    if (this.#isClosed) {
      throw new ElysiaError({
        code: EXTRACTOR_CLOSED_ERROR_CODE,
        domain: ErrorDomain.AGENT,
        message: `MemoryExtractor has already been closed for session "${sessionId}"`,
        httpStatus: HTTP_STATUS_SERVICE_UNAVAILABLE,
        retryable: false,
        details: { sessionId },
      })
    }
  }

  #createDebounceTimer(sessionId: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const pending = this.#pendingDebounces.get(sessionId)
      if (!pending || this.#isClosed) return
      this.#pendingDebounces.delete(sessionId)
      void this.extractNow(pending.context).catch((error: unknown) => {
        this.#logger?.warn(
          { err: error, sessionId },
          'background memory extraction failed; cursor preserved for next retry',
        )
      })
    }, this.#config.coalesceMs)
    timer.unref?.()
    return timer
  }

  #clearPendingDebounce(sessionId: string): void {
    const existing = this.#pendingDebounces.get(sessionId)
    if (!existing) return
    clearTimeout(existing.timer)
    this.#pendingDebounces.delete(sessionId)
  }

  async #trackInFlightTask<TResult>(promise: Promise<TResult>): Promise<TResult> {
    this.#inFlightTasks.add(promise)
    try {
      return await promise
    } finally {
      this.#inFlightTasks.delete(promise)
    }
  }

  async #runLockedExtraction(
    context: ExtractionSessionContext,
    externalSignal?: AbortSignal,
  ): Promise<ExtractionRunResult> {
    this.#assertOpen(context.sessionId)
    const cursorSeq = await this.#cursorStore.get(context.sessionId)
    const rawEvents = await this.#appender.loadAllEvents(context.sessionId, cursorSeq)
    const dialogueEvents = rawEvents.filter(isExtractableDialogueEvent)
    if (dialogueEvents.length === 0) {
      return buildSkippedExtractionResult(context.sessionId, cursorSeq)
    }

    const controller = new AbortController()
    const signal = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal
    this.#inFlightControllers.add(controller)

    try {
      this.#assertOpen(context.sessionId)
      signal.throwIfAborted()
      const candidates = await this.#extractCandidates({
        context,
        events: Object.freeze(dialogueEvents),
        signal,
      })
      this.#assertOpen(context.sessionId)
      signal.throwIfAborted()

      const { accepted, rejected } = routeExtractedCandidates(candidates, context, this.#config)
      const savedMemories = await this.#persistAcceptedCandidates(accepted, signal)
      const maxProcessedSeq = dialogueEvents[dialogueEvents.length - 1]?.seq ?? cursorSeq
      await this.#cursorStore.set(context.sessionId, maxProcessedSeq)

      return Object.freeze({
        sessionId: context.sessionId,
        fromSeq: cursorSeq,
        toSeq: maxProcessedSeq,
        processedEventCount: dialogueEvents.length,
        savedMemories: Object.freeze(savedMemories),
        rejectedCandidates: rejected,
        isSkippedNoNewEvents: false,
      })
    } finally {
      this.#inFlightControllers.delete(controller)
    }
  }

  async #persistAcceptedCandidates(
    accepted: readonly UpsertMemoryInput[],
    signal: AbortSignal,
  ): Promise<AgentMemoryEntry[]> {
    const saved: AgentMemoryEntry[] = []
    for (const upsertInput of accepted) {
      this.#assertOpen(upsertInput.sourceSessionId ?? '')
      signal.throwIfAborted()
      saved.push(await this.#memoryService.upsert(upsertInput))
    }
    return saved
  }
}

function buildSkippedExtractionResult(sessionId: string, cursorSeq: number): ExtractionRunResult {
  return Object.freeze({
    sessionId,
    fromSeq: cursorSeq,
    toSeq: cursorSeq,
    processedEventCount: 0,
    savedMemories: Object.freeze([]),
    rejectedCandidates: Object.freeze([]),
    isSkippedNoNewEvents: true,
  })
}

/**
 * Factory creating a configured {@link MemoryExtractor}.
 *
 * @param options - Event store, memory service, extractor callback, config, cursor store, and logger.
 * @returns Configured {@link MemoryExtractor}.
 */
export function createMemoryExtractor(options: MemoryExtractorOptions): MemoryExtractor {
  return new MemoryExtractor(options)
}
