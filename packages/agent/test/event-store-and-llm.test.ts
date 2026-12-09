import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createSqliteConnection,
  DbDialect,
  EventSurface,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'
import {
  type ConfigService,
  type Context,
  createKernel,
  ElysiaError,
  ErrorDomain,
  KernelErrorCode,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { computeRetryDelayMs, LlmService, parseRetryAfterMs } from '../src/llm/service.ts'
import {
  addTokenUsageBuckets,
  getPromptInputTokens,
  getTotalOutputTokens,
  getTotalTokens,
  normalizeProviderTokenUsage,
  TokenMeter,
} from '../src/llm/token-meter.ts'
import {
  ContentBlockType,
  FinishReason,
  LLM_STREAM_EVENT,
  LlmErrorCode,
  type LlmModelInfo,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type TokenUsageBuckets,
} from '../src/llm/types.ts'
import { createDurableInbox } from '../src/loop/inbox.ts'
import { TurnMachine } from '../src/loop/turn-machine.ts'
import { AgentLoopConfigSchema, TurnPhase } from '../src/loop/types.ts'
import { PromptComposer } from '../src/prompt/composer.ts'
import { deriveMessages } from '../src/session/projection.ts'
import { createSessionDbHandle, EventAppender, readSessionJsonl } from '../src/session/store.ts'
import {
  AGENT_EVENT_APPENDED_EVENT,
  type AgentEventRecord,
  AgentEventType,
  createDeliveryRoute,
  type PrincipalRef,
  SessionErrorCode,
} from '../src/session/types.ts'
import { createFiveGateToolPipeline } from '../src/tools/pipeline.ts'
import { createToolRegistry } from '../src/tools/registry.ts'
import { ToolApprovalPolicy, ToolRiskLevel } from '../src/tools/types.ts'

const CONCURRENT_WRITE_COUNT = 30
const EXPORT_BATCH_SIZE = 2
const SMALL_PAYLOAD_LIMIT_BYTES = 128
const OVERSIZED_TEXT_LENGTH = 512
const FIXED_NOW_MS = 1_765_173_600_000
const RETRY_AFTER_SECONDS = 3
const RETRY_AFTER_EXPECTED_MS = 3_000
const HTTP_DATE_DELAY_MS = 5_000
const TEST_SECRET_API_KEY = 'sk-live-top-secret-99887766'
const TEST_BEARER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.secret-payload.sig'
const TEST_CREDENTIAL_URL = 'https://ops:superPass987@gateway.example.test/v1'
const CONTEXT_WINDOW_TOKENS = 10_000
const HIGH_WATERMARK_TOKENS = 8_000
const ANTHROPIC_UNCACHED = 1_200
const ANTHROPIC_CACHE_READ = 8_000
const ANTHROPIC_CACHE_WRITE = 500
const ANTHROPIC_OUTPUT = 350
const OPENAI_TOTAL_INPUT = 5_000
const OPENAI_CACHED_INPUT = 2_000
const OPENAI_TOTAL_OUTPUT = 900
const OPENAI_REASONING = 400
const HTTP_STATUS_RATE_LIMITED = 429
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_BAD_REQUEST = 400
const SMALL_LRU_ANCHOR_CAPACITY = 2
const SESSION_A_PROMPT_UNCACHED = 1_000
const SESSION_A_CACHE_READ = 3_000
const SESSION_A_CACHE_WRITE = 200
const SESSION_A_OUTPUT = 300
const SESSION_A_REASONING = 150
const SESSION_B_STEP1_INPUT = 600
const SESSION_B_STEP1_OUTPUT = 80
const SESSION_B_STEP2_INPUT = 950
const SESSION_B_STEP2_OUTPUT = 120
const TEST_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-meter-test',
  displayName: 'Meter Tester',
  role: 'member',
  isAdmin: false,
})

const activeConnections: SqliteConnectionHandle[] = []
const activeKernels: KernelHandle[] = []
const tempDirs: string[] = []

class StubSecretConfigService extends Service {
  static readonly provide = 'config' as const
  private readonly secrets: Readonly<Record<string, string>>

  constructor(ctx: Context, secrets: Readonly<Record<string, string>>) {
    super(ctx, 'config')
    this.secrets = secrets
  }

  listSecretKeys(): readonly string[] {
    return Object.keys(this.secrets)
  }

  getSecret(key: string): string | undefined {
    return this.secrets[key]
  }
}

async function createMemoryStoreHarness(options?: {
  readonly maxPayloadBytes?: number
  readonly ctx?: Context
}): Promise<{
  readonly appender: EventAppender
  readonly emitted: AgentEventRecord[]
}> {
  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  activeConnections.push(connection)
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
  })
  await runner.migrateToLatest()

  const emitted: AgentEventRecord[] = []
  const appender = new EventAppender({
    db: createSessionDbHandle(connection.kysely),
    ctx: options?.ctx,
    maxPayloadBytes: options?.maxPayloadBytes,
    onEventAppended: (record) => {
      emitted.push(record)
    },
    now: () => FIXED_NOW_MS,
  })
  return { appender, emitted }
}

function createSilentKernel(): {
  readonly kernel: KernelHandle
  readonly capturedLogs: string[]
} {
  const capturedLogs: string[] = []
  const kernel = createKernel({
    rootDir: '/virtual/agent-test',
    logLevel: LogLevel.DEBUG,
    logDestination: {
      write(chunk: string): void {
        capturedLogs.push(chunk)
      },
    },
  })
  activeKernels.push(kernel)
  return { kernel, capturedLogs }
}

function createFailingStream(errorFactory: () => Error): AsyncIterable<LlmStreamChunk> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
      return {
        async next(): Promise<IteratorResult<LlmStreamChunk>> {
          throw errorFactory()
        },
      }
    },
  }
}

function createModelInfo(providerId: string, modelName: string): LlmModelInfo {
  return {
    id: `${providerId}/${modelName}`,
    providerId,
    displayName: modelName,
    capabilities: {
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxOutputTokens: 4_096,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: true,
      supportsPromptCache: true,
    },
  }
}

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    await kernel?.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
  }
  while (activeConnections.length > 0) {
    const connection = activeConnections.pop()
    await connection?.close()
  }
  while (tempDirs.length > 0) {
    const dirPath = tempDirs.pop()
    if (dirPath) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('EventAppender concurrency, validation, deepFreeze, and lossless .jsonl export', () => {
  it('serializes concurrent per-session appends without seq collisions and emits post-commit events', async () => {
    const { kernel } = createSilentKernel()
    const busEvents: AgentEventRecord[] = []
    kernel.root.events.on(AGENT_EVENT_APPENDED_EVENT, (record: AgentEventRecord) => {
      busEvents.push(record)
    })

    const { appender } = await createMemoryStoreHarness({ ctx: kernel.root })
    const session = await appender.createSession({
      conversationKey: 'cli:local:concurrent',
      platform: 'cli',
      botId: 'local',
      channelId: 'main',
      modelId: 'anthropic/claude-sonnet-4-5',
    })

    const writes = Array.from({ length: CONCURRENT_WRITE_COUNT }, (_, idx) =>
      appender.append({
        sessionId: session.id,
        turnId: `turn_${idx}`,
        type: AgentEventType.USER_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: `msg-${idx}` }] },
      }),
    )

    const committed = await Promise.all(writes)
    const seqs = committed.map((record) => record.seq).sort((a, b) => a - b)
    const expectedSeqs = Array.from({ length: CONCURRENT_WRITE_COUNT }, (_, idx) => idx + 1)

    expect(seqs).toEqual(expectedSeqs)
    expect(busEvents.map((record) => record.seq)).toEqual(expectedSeqs)
    expect((await appender.getSession(session.id))?.lastSeq).toBe(CONCURRENT_WRITE_COUNT)
  })

  it('deeply freezes appended records against mutation and rejects invalid payloads', async () => {
    const { appender } = await createMemoryStoreHarness({
      maxPayloadBytes: SMALL_PAYLOAD_LIMIT_BYTES,
    })
    const session = await appender.createSession({
      conversationKey: 'cli:local:hygiene',
      platform: 'cli',
      botId: 'local',
      channelId: 'main',
      modelId: 'anthropic/claude-sonnet-4-5',
    })

    const mutableInput = { nested: { label: 'original' } }
    const committed = await appender.append({
      sessionId: session.id,
      turnId: 'turn_freeze',
      type: AgentEventType.USER_MESSAGE,
      payload: mutableInput,
    })

    mutableInput.nested.label = 'mutated-after-call'
    expect((committed.payload.nested as { label: string }).label).toBe('original')
    expect(Object.isFrozen(committed)).toBe(true)
    expect(Object.isFrozen(committed.payload)).toBe(true)
    expect(Object.isFrozen(committed.payload.nested)).toBe(true)
    expect(() => {
      ;(committed.payload.nested as { label: string }).label = 'tamper'
    }).toThrow(TypeError)

    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_undef',
        type: AgentEventType.USER_MESSAGE,
        payload: { invalid: undefined },
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_INVALID })

    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_nan',
        type: AgentEventType.USER_MESSAGE,
        payload: { score: Number.NaN },
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_INVALID })

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_cycle',
        type: AgentEventType.USER_MESSAGE,
        payload: cyclic,
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_INVALID })

    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_big',
        type: AgentEventType.USER_MESSAGE,
        payload: { text: 'B'.repeat(OVERSIZED_TEXT_LENGTH) },
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_PAYLOAD_TOO_LARGE })

    // Non-plain objects (Date/Map/Set) and __proto__ keys must be rejected instead of silently coerced.
    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_date',
        type: AgentEventType.USER_MESSAGE,
        payload: { when: new Date(FIXED_NOW_MS) },
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_INVALID })

    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_map',
        type: AgentEventType.USER_MESSAGE,
        payload: { bag: new Map([['a', 1]]) },
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_INVALID })

    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>
    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_proto',
        type: AgentEventType.USER_MESSAGE,
        payload: protoPayload,
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_INVALID })

    // Non-finite pagination/export parameters must fail cleanly instead of throwing SqliteError.
    await expect(appender.listEvents(session.id, { limit: Number.NaN })).rejects.toMatchObject({
      code: SessionErrorCode.EVENT_INVALID,
    })

    await expect(appender.listEvents(session.id, { afterSeq: Number.NaN })).rejects.toMatchObject({
      code: SessionErrorCode.EVENT_INVALID,
    })

    await expect(
      appender.exportSessionJsonl({
        sessionId: session.id,
        outputPath: path.join(os.tmpdir(), 'unused.jsonl'),
        batchSize: Number.NaN,
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.EVENT_INVALID })

    expect(() => createDeliveryRoute({ platform: '   ', botId: 'b', channelId: 'c' })).toThrow(
      ElysiaError,
    )

    await appender.flushAndClose()
    await expect(
      appender.append({
        sessionId: session.id,
        turnId: 'turn_closed',
        type: AgentEventType.USER_MESSAGE,
        payload: { text: 'closed' },
      }),
    ).rejects.toMatchObject({ code: SessionErrorCode.STORE_CLOSED })
  })

  it('tracks in-flight createSession writes in flushAndClose and rejects missing/unwritable .jsonl.gz paths cleanly', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-agent-stream-err-'))
    tempDirs.push(tempDir)
    const { appender } = await createMemoryStoreHarness()

    // Missing .jsonl.gz archive must reject the Promise cleanly without an unhandled stream error crash.
    const missingGzipPath = path.join(tempDir, 'does-not-exist.jsonl.gz')
    await expect(readSessionJsonl(missingGzipPath)).rejects.toThrow(/ENOENT/)

    // Concurrently closing while createSession is running must wait for the session insert to finish.
    const createPromise = appender.createSession({
      conversationKey: 'cli:local:inflight-create',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-close',
      modelId: 'anthropic/claude-sonnet-4-5',
    })
    const closePromise = appender.flushAndClose()
    const [createdSession] = await Promise.all([createPromise, closePromise])
    expect((await appender.getSession(createdSession.id))?.id).toBe(createdSession.id)

    // Exporting gzip to an existing directory path must reject cleanly without crashing Node.
    const { appender: exportAppender } = await createMemoryStoreHarness()
    const exportSession = await exportAppender.createSession({
      conversationKey: 'cli:local:export-err',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-err',
      modelId: 'anthropic/claude-sonnet-4-5',
    })
    const existingDirPath = path.join(tempDir, 'dir-as-file.jsonl.gz')
    await mkdir(existingDirPath, { recursive: true })
    await expect(
      exportAppender.exportSessionJsonl({
        sessionId: exportSession.id,
        outputPath: existingDirPath,
        gzip: true,
      }),
    ).rejects.toThrow()
  })

  it('exports lossless .jsonl and .jsonl.gz archives via cursor batches with identical replay projection', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-agent-export-'))
    tempDirs.push(tempDir)
    const { appender } = await createMemoryStoreHarness()

    const session = await appender.createSession({
      conversationKey: 'cli:local:export',
      platform: 'cli',
      botId: 'local',
      channelId: 'export-ch',
      modelId: 'anthropic/claude-sonnet-4-5',
    })

    await appender.append({
      sessionId: session.id,
      turnId: 'turn_1',
      type: AgentEventType.USER_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: 'First question' }] },
    })
    await appender.append({
      sessionId: session.id,
      turnId: 'turn_1',
      type: AgentEventType.ASSISTANT_ATTEMPT,
      surface: EventSurface.EPHEMERAL,
      ignorable: 1,
      payload: { partialText: 'dropped' },
    })
    await appender.append({
      sessionId: session.id,
      turnId: 'turn_1',
      type: AgentEventType.ASSISTANT_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: 'First answer' }] },
    })
    await appender.append({
      sessionId: session.id,
      turnId: 'turn_2',
      type: AgentEventType.COMPACTION_APPLIED,
      surface: EventSurface.REPLACE,
      ignorable: 0,
      payload: {
        kind: 'auto',
        replacesThroughSeq: 3,
        summary: 'Discussed first question.',
        reclaimedEstimatedTokens: 50,
        compactedEventCount: 3,
      },
    })
    await appender.append({
      sessionId: session.id,
      turnId: 'turn_2',
      type: AgentEventType.USER_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: 'Second question' }] },
    })

    const plainPath = path.join(tempDir, 'nested', `${session.id}.jsonl`)
    const gzipPath = path.join(tempDir, 'nested', `${session.id}.jsonl.gz`)

    const plainResult = await appender.exportSessionJsonl({
      sessionId: session.id,
      outputPath: plainPath,
      batchSize: EXPORT_BATCH_SIZE,
    })
    const gzipResult = await appender.exportSessionJsonl({
      sessionId: session.id,
      outputPath: gzipPath,
      gzip: true,
      batchSize: EXPORT_BATCH_SIZE,
    })

    expect(plainResult.eventCount).toBe(5)
    expect(plainResult.lastSeq).toBe(5)
    expect(plainResult.isGzipped).toBe(false)
    expect(gzipResult.eventCount).toBe(5)
    expect(gzipResult.isGzipped).toBe(true)

    const liveEvents = await appender.loadAllEvents(session.id)
    const fastSlice = await appender.loadEventsFromLatestReplace(session.id)
    expect(fastSlice.map((ev) => ev.seq)).toEqual([4, 5])

    const parsedPlain = await readSessionJsonl(plainPath)
    const parsedGzip = await readSessionJsonl(gzipPath)

    expect(parsedPlain.meta._meta).toBe(true)
    expect(parsedPlain.meta.sessionId).toBe(session.id)
    expect(parsedPlain.events).toEqual(liveEvents)
    expect(parsedGzip.events).toEqual(liveEvents)
    expect(deriveMessages(parsedPlain.events)).toEqual(deriveMessages(liveEvents))
    expect(deriveMessages(fastSlice)).toEqual(deriveMessages(liveEvents))
  })
})

describe('TokenMeter mutually exclusive 4-bucket accounting and replay-aware anchoring', () => {
  it('normalizes Anthropic and OpenAI usage into strictly mutually exclusive buckets without double counting', () => {
    const anthropicBuckets = normalizeProviderTokenUsage({
      uncachedInput: ANTHROPIC_UNCACHED,
      cacheRead: ANTHROPIC_CACHE_READ,
      cacheWrite: ANTHROPIC_CACHE_WRITE,
      output: ANTHROPIC_OUTPUT,
    })
    expect(anthropicBuckets).toEqual({
      uncachedInput: ANTHROPIC_UNCACHED,
      cacheRead: ANTHROPIC_CACHE_READ,
      cacheWrite: ANTHROPIC_CACHE_WRITE,
      output: ANTHROPIC_OUTPUT,
      reasoning: 0,
    })
    expect(getPromptInputTokens(anthropicBuckets)).toBe(
      ANTHROPIC_UNCACHED + ANTHROPIC_CACHE_READ + ANTHROPIC_CACHE_WRITE,
    )

    const openaiBuckets = normalizeProviderTokenUsage({
      totalInputTokens: OPENAI_TOTAL_INPUT,
      cacheRead: OPENAI_CACHED_INPUT,
      output: OPENAI_TOTAL_OUTPUT,
      reasoning: OPENAI_REASONING,
      isReasoningIncludedInOutput: true,
    })
    expect(openaiBuckets).toEqual({
      uncachedInput: OPENAI_TOTAL_INPUT - OPENAI_CACHED_INPUT,
      cacheRead: OPENAI_CACHED_INPUT,
      cacheWrite: 0,
      output: OPENAI_TOTAL_OUTPUT - OPENAI_REASONING,
      reasoning: OPENAI_REASONING,
    })
    expect(getPromptInputTokens(openaiBuckets)).toBe(OPENAI_TOTAL_INPUT)
    expect(getTotalOutputTokens(openaiBuckets)).toBe(OPENAI_TOTAL_OUTPUT)
    expect(getTotalTokens(openaiBuckets)).toBe(OPENAI_TOTAL_INPUT + OPENAI_TOTAL_OUTPUT)

    const combined = addTokenUsageBuckets(anthropicBuckets, openaiBuckets)
    expect(getTotalTokens(combined)).toBe(
      getTotalTokens(anthropicBuckets) + getTotalTokens(openaiBuckets),
    )
  })

  it('tracks exact API anchor + post-anchor delta and resets anchor on surface=replace compaction', async () => {
    const { appender } = await createMemoryStoreHarness()
    const session = await appender.createSession({
      conversationKey: 'cli:local:meter',
      platform: 'cli',
      botId: 'local',
      channelId: 'meter-ch',
      modelId: 'anthropic/claude-sonnet-4-5',
    })

    const ev1 = await appender.append({
      sessionId: session.id,
      turnId: 't1',
      type: AgentEventType.USER_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: 'Initial prompt' }] },
    })
    const ev2 = await appender.append({
      sessionId: session.id,
      turnId: 't1',
      type: AgentEventType.ASSISTANT_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: 'Initial reply' }] },
    })

    const meter = new TokenMeter()
    const step1Usage: TokenUsageBuckets = {
      uncachedInput: 1_000,
      cacheRead: 6_500,
      cacheWrite: 300,
      output: 200,
      reasoning: 0,
    }
    meter.recordUsage(ev2.seq, step1Usage, FIXED_NOW_MS)

    const updatedTotals = await appender.addSessionTokenUsage(session.id, step1Usage)
    expect(updatedTotals).toEqual({
      input: 1_000,
      output: 200,
      cacheRead: 6_500,
      cacheWrite: 300,
      reasoning: 0,
    })

    // Add an ephemeral ignorable event (must contribute 0) and a visible follow-up message.
    await appender.append({
      sessionId: session.id,
      turnId: 't2',
      type: AgentEventType.ASSISTANT_ATTEMPT,
      surface: EventSurface.EPHEMERAL,
      ignorable: 1,
      payload: { noise: 'ignored'.repeat(100) },
    })
    await appender.append({
      sessionId: session.id,
      turnId: 't2',
      type: AgentEventType.USER_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: '你好世界 hello world' }] },
    })

    const eventsBeforeCompact = await appender.loadAllEvents(session.id)
    const anchoredEstimate = meter.measureContextTokens(eventsBeforeCompact)
    expect(anchoredEstimate.isAnchored).toBe(true)
    expect(anchoredEstimate.anchorTokens).toBe(HIGH_WATERMARK_TOKENS)
    expect(anchoredEstimate.deltaEstimatedTokens).toBeGreaterThan(0)
    expect(anchoredEstimate.totalTokens).toBe(
      anchoredEstimate.anchorTokens + anchoredEstimate.deltaEstimatedTokens,
    )
    expect(
      meter.shouldTriggerAutoCompact(anchoredEstimate.totalTokens, CONTEXT_WINDOW_TOKENS),
    ).toBe(true)

    // Append a surface=replace compaction anchor -> TokenMeter must automatically invalidate stale anchor.
    await appender.append({
      sessionId: session.id,
      turnId: 't2',
      type: AgentEventType.COMPACTION_APPLIED,
      surface: EventSurface.REPLACE,
      ignorable: 0,
      payload: {
        kind: 'auto',
        replacesThroughSeq: ev1.seq + 3,
        summary: 'Concise summary.',
        reclaimedEstimatedTokens: 7_500,
        compactedEventCount: 4,
      },
    })

    const eventsAfterCompact = await appender.loadAllEvents(session.id)
    const postCompactEstimate = meter.measureContextTokens(eventsAfterCompact)
    expect(postCompactEstimate.isAnchored).toBe(false)
    expect(postCompactEstimate.replaceAnchorSeq).toBe(5)
    expect(postCompactEstimate.totalTokens).toBeLessThan(1_000)
    // Cumulative billing totals remain preserved even after anchor reset.
    expect(getTotalTokens(meter.getCumulativeUsage())).toBe(HIGH_WATERMARK_TOKENS)
  })

  it('isolates per-session anchors concurrently on a shared TokenMeter with bounded LRU eviction', async () => {
    const { appender } = await createMemoryStoreHarness()
    const sessionA = await appender.createSession({
      conversationKey: 'cli:local:meter-a',
      platform: 'cli',
      botId: 'local',
      channelId: 'meter-a',
      modelId: 'anthropic/claude-sonnet-4-5',
    })
    const sessionB = await appender.createSession({
      conversationKey: 'cli:local:meter-b',
      platform: 'cli',
      botId: 'local',
      channelId: 'meter-b',
      modelId: 'anthropic/claude-sonnet-4-5',
    })

    const [aUser, aAssistant] = await appender.appendBatchInSession(sessionA.id, [
      {
        sessionId: sessionA.id,
        turnId: 'ta-1',
        type: AgentEventType.USER_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Session A prompt' }] },
      },
      {
        sessionId: sessionA.id,
        turnId: 'ta-1',
        type: AgentEventType.ASSISTANT_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Session A reply' }] },
      },
    ])
    const [, bAssistant] = await appender.appendBatchInSession(sessionB.id, [
      {
        sessionId: sessionB.id,
        turnId: 'tb-1',
        type: AgentEventType.USER_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Session B prompt' }] },
      },
      {
        sessionId: sessionB.id,
        turnId: 'tb-1',
        type: AgentEventType.ASSISTANT_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Session B reply' }] },
      },
    ])

    const sharedMeter = new TokenMeter({ maxAnchorSessions: SMALL_LRU_ANCHOR_CAPACITY })
    const usageA: TokenUsageBuckets = {
      uncachedInput: SESSION_A_PROMPT_UNCACHED,
      cacheRead: SESSION_A_CACHE_READ,
      cacheWrite: SESSION_A_CACHE_WRITE,
      output: SESSION_A_OUTPUT,
      reasoning: SESSION_A_REASONING,
    }
    const usageB: TokenUsageBuckets = {
      uncachedInput: SESSION_B_STEP1_INPUT,
      cacheRead: 0,
      cacheWrite: 0,
      output: SESSION_B_STEP1_OUTPUT,
      reasoning: 0,
    }

    sharedMeter.recordUsage((aAssistant as AgentEventRecord).seq, usageA, FIXED_NOW_MS, sessionA.id)
    sharedMeter.recordUsage((bAssistant as AgentEventRecord).seq, usageB, FIXED_NOW_MS, sessionB.id)

    const estimateA = sharedMeter.measureContextTokens(
      await appender.loadAllEvents(sessionA.id),
      0,
      sessionA.id,
    )
    const estimateB = sharedMeter.measureContextTokens(
      await appender.loadAllEvents(sessionB.id),
      0,
      sessionB.id,
    )
    expect(estimateA.isAnchored).toBe(true)
    expect(estimateB.isAnchored).toBe(true)
    expect(estimateA.anchorTokens).toBe(getTotalTokens(usageA))
    expect(estimateB.anchorTokens).toBe(getTotalTokens(usageB))
    expect(sharedMeter.getAnchor()).toBeNull()

    // Compaction replace anchor in sessionA invalidates only sessionA, leaving sessionB intact.
    await appender.append({
      sessionId: sessionA.id,
      turnId: 'ta-2',
      type: AgentEventType.COMPACTION_APPLIED,
      surface: EventSurface.REPLACE,
      ignorable: 0,
      payload: {
        kind: 'auto',
        replacesThroughSeq: (aUser as AgentEventRecord).seq + 1,
        summary: 'Session A compacted.',
        reclaimedEstimatedTokens: 4_000,
        compactedEventCount: 2,
      },
    })
    const postCompactA = sharedMeter.measureContextTokens(
      await appender.loadAllEvents(sessionA.id),
      0,
      sessionA.id,
    )
    const stillAnchoredB = sharedMeter.measureContextTokens(
      await appender.loadAllEvents(sessionB.id),
      0,
      sessionB.id,
    )
    expect(postCompactA.isAnchored).toBe(false)
    expect(stillAnchoredB.isAnchored).toBe(true)
    expect(stillAnchoredB.anchorTokens).toBe(getTotalTokens(usageB))

    // Bounded LRU capacity (2): touch sessionB, add sessionC + sessionD -> sessionC evicted after B is refreshed.
    sharedMeter.recordUsage(1, usageA, FIXED_NOW_MS, 'sess-c')
    sharedMeter.measureContextTokens(await appender.loadAllEvents(sessionB.id), 0, sessionB.id)
    sharedMeter.recordUsage(1, usageA, FIXED_NOW_MS, 'sess-d')
    expect(sharedMeter.getAnchor(sessionB.id)).not.toBeNull()
    expect(sharedMeter.getAnchor('sess-d')).not.toBeNull()
    expect(sharedMeter.getAnchor('sess-c')).toBeNull()

    // Explicit resetAnchor(sessionId) only removes the targeted session slot.
    sharedMeter.resetAnchor(sessionB.id)
    expect(sharedMeter.getAnchor(sessionB.id)).toBeNull()
    expect(sharedMeter.getAnchor('sess-d')).not.toBeNull()
  })

  it('wires TurnMachine to record exact per-session API usage anchors on both text and pure tool-call steps', async () => {
    const { kernel } = createSilentKernel()
    await kernel
      .mountRootChild(RootChildGroup.CONTROL_PLANE, (ctx) => {
        new StubSecretConfigService(ctx, {})
      })
      .await()
    await kernel
      .mountRootChild(RootChildGroup.BUSINESS, LlmService, {
        defaultMaxRetries: 0,
        sleep: async () => {},
      })
      .await()

    const llm = kernel.root.get('llm', true) as LlmService
    const { appender } = await createMemoryStoreHarness({ ctx: kernel.root })
    const inbox = createDurableInbox({ appender })
    const registry = createToolRegistry()
    const pipeline = createFiveGateToolPipeline(kernel.root, registry)
    const promptComposer = new PromptComposer()
    const sharedMeter = new TokenMeter()

    registry.register({
      name: 'meter.ping',
      description: 'Return pong for anchor test',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      async execute() {
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'pong' }] }
      },
    })

    const sessionA = await appender.createSession({
      conversationKey: 'cli:local:turn-meter-a',
      platform: 'cli',
      botId: 'local',
      channelId: 'tm-a',
      modelId: 'meter/v1',
    })
    const sessionB = await appender.createSession({
      conversationKey: 'cli:local:turn-meter-b',
      platform: 'cli',
      botId: 'local',
      channelId: 'tm-b',
      modelId: 'meter/v1',
    })

    let sessionBCalls = 0
    let observedMidTurnToolAnchorSeq: number | null = null
    let observedMidTurnToolAnchorPrompt = 0
    llm.registerProvider({
      id: 'meter',
      displayName: 'Meter Provider',
      listModels: () => [createModelInfo('meter', 'v1')],
      async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        if (req.metadata?.sessionId === sessionA.id) {
          yield { type: 'message_start', model: req.modelId }
          yield { type: 'block_start', index: 0, blockType: 'text' }
          yield { type: 'text_delta', index: 0, text: 'Anchored answer A' }
          yield { type: 'block_stop', index: 0 }
          yield {
            type: 'usage',
            usage: {
              uncachedInput: SESSION_A_PROMPT_UNCACHED,
              cacheRead: SESSION_A_CACHE_READ,
              cacheWrite: SESSION_A_CACHE_WRITE,
              output: SESSION_A_OUTPUT,
              reasoning: SESSION_A_REASONING,
            },
          }
          yield { type: 'message_stop', finishReason: FinishReason.STOP }
          return
        }

        sessionBCalls += 1
        if (sessionBCalls === 1) {
          yield { type: 'message_start', model: req.modelId }
          yield {
            type: 'block_start',
            index: 0,
            blockType: 'tool_use',
            toolUseId: 'call_meter_1',
            toolName: 'meter.ping',
          }
          yield { type: 'tool_input_delta', index: 0, partialJson: '{}' }
          yield { type: 'block_stop', index: 0 }
          yield {
            type: 'usage',
            usage: {
              uncachedInput: SESSION_B_STEP1_INPUT,
              cacheRead: 0,
              cacheWrite: 0,
              output: SESSION_B_STEP1_OUTPUT,
              reasoning: 0,
            },
          }
          yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
          return
        }

        const step1Anchor = sharedMeter.getAnchor(sessionB.id)
        observedMidTurnToolAnchorSeq = step1Anchor?.anchorSeq ?? null
        observedMidTurnToolAnchorPrompt = step1Anchor?.exactPromptTokens ?? 0

        yield { type: 'message_start', model: req.modelId }
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: 'Anchored answer B' }
        yield { type: 'block_stop', index: 0 }
        yield {
          type: 'usage',
          usage: {
            uncachedInput: SESSION_B_STEP2_INPUT,
            cacheRead: 0,
            cacheWrite: 0,
            output: SESSION_B_STEP2_OUTPUT,
            reasoning: 0,
          },
        }
        yield { type: 'message_stop', finishReason: FinishReason.STOP }
      },
    })

    const loopConfig = AgentLoopConfigSchema.parse({ defaultModel: 'meter/v1' })
    const machineA = new TurnMachine({
      ctx: kernel.root,
      llm,
      appender,
      inbox,
      registry,
      pipeline,
      promptComposer,
      config: loopConfig,
      tokenMeter: sharedMeter,
      sessionId: sessionA.id,
      turnId: 'turn-meter-a',
      modelId: 'meter/v1',
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Question A' }],
      principal: TEST_PRINCIPAL,
      signal: new AbortController().signal,
      now: () => FIXED_NOW_MS,
    })
    const machineB = new TurnMachine({
      ctx: kernel.root,
      llm,
      appender,
      inbox,
      registry,
      pipeline,
      promptComposer,
      config: loopConfig,
      tokenMeter: sharedMeter,
      sessionId: sessionB.id,
      turnId: 'turn-meter-b',
      modelId: 'meter/v1',
      initialContent: [{ type: ContentBlockType.TEXT, text: 'Question B' }],
      principal: TEST_PRINCIPAL,
      signal: new AbortController().signal,
      now: () => FIXED_NOW_MS,
    })

    const [outcomeA, outcomeB] = await Promise.all([machineA.run(), machineB.run()])
    expect(outcomeA.finalPhase).toBe(TurnPhase.COMPLETED)
    expect(outcomeB.finalPhase).toBe(TurnPhase.COMPLETED)

    const eventsA = await appender.loadAllEvents(sessionA.id)
    const assistantA = eventsA.find((ev) => ev.type === AgentEventType.ASSISTANT_MESSAGE)
    const anchorA = sharedMeter.getAnchor(sessionA.id)
    expect(anchorA).toEqual({
      anchorSeq: assistantA?.seq,
      exactPromptTokens: SESSION_A_PROMPT_UNCACHED + SESSION_A_CACHE_READ + SESSION_A_CACHE_WRITE,
      exactOutputTokens: SESSION_A_OUTPUT + SESSION_A_REASONING,
      recordedAt: FIXED_NOW_MS,
    })
    const measuredA = sharedMeter.measureContextTokens(eventsA, 0, sessionA.id)
    expect(measuredA.isAnchored).toBe(true)
    expect(measuredA.anchorTokens).toBe(
      SESSION_A_PROMPT_UNCACHED +
        SESSION_A_CACHE_READ +
        SESSION_A_CACHE_WRITE +
        SESSION_A_OUTPUT +
        SESSION_A_REASONING,
    )

    const eventsB = await appender.loadAllEvents(sessionB.id)
    const toolCallB = eventsB.find((ev) => ev.type === AgentEventType.TOOL_CALL)
    const assistantB = eventsB.find((ev) => ev.type === AgentEventType.ASSISTANT_MESSAGE)
    expect(observedMidTurnToolAnchorSeq).toBe(toolCallB?.seq)
    expect(observedMidTurnToolAnchorPrompt).toBe(SESSION_B_STEP1_INPUT)

    const anchorB = sharedMeter.getAnchor(sessionB.id)
    expect(anchorB).toEqual({
      anchorSeq: assistantB?.seq,
      exactPromptTokens: SESSION_B_STEP2_INPUT,
      exactOutputTokens: SESSION_B_STEP2_OUTPUT,
      recordedAt: FIXED_NOW_MS,
    })
  })
})

describe('LlmService (ctx.llm) waterfall, Retry-After backoff, fallback, and zero-secret logging', () => {
  it('supports provider registry, llm/stream waterfall, Retry-After backoff, fallback, and complete()', async () => {
    const { kernel, capturedLogs } = createSilentKernel()
    await kernel
      .mountRootChild(RootChildGroup.CONTROL_PLANE, (ctx) => {
        new StubSecretConfigService(ctx, { 'llm.primaryKey': TEST_SECRET_API_KEY })
      })
      .await()

    const sleepDelays: number[] = []
    const llmFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, {
      defaultMaxRetries: 1,
      retryBaseDelayMs: 500,
      retryJitterRatio: 0,
      sleep: async (delayMs: number, signal: AbortSignal) => {
        signal.throwIfAborted()
        sleepDelays.push(delayMs)
      },
      now: () => FIXED_NOW_MS,
      random: () => 0,
    })
    await llmFiber.await()

    const llm = kernel.root.get('llm', true) as LlmService
    expect(LlmService.provide).toBe('llm')

    let primaryCalls = 0
    const primaryProvider: LlmProvider = {
      id: 'primary',
      displayName: 'Primary',
      listModels: () => [createModelInfo('primary', 'fast')],
      stream() {
        primaryCalls += 1
        return createFailingStream(() => {
          if (primaryCalls === 1) {
            return new ElysiaError({
              code: LlmErrorCode.RATE_LIMITED,
              domain: ErrorDomain.AGENT,
              message: `Rate limited for key ${TEST_SECRET_API_KEY} Authorization: Bearer ${TEST_BEARER_TOKEN}`,
              httpStatus: HTTP_STATUS_RATE_LIMITED,
              retryable: true,
              details: { retryAfter: String(RETRY_AFTER_SECONDS) },
            })
          }
          return new ElysiaError({
            code: LlmErrorCode.UPSTREAM_ERROR,
            domain: ErrorDomain.AGENT,
            message: `Upstream failed at ${TEST_CREDENTIAL_URL}`,
            httpStatus: HTTP_STATUS_BAD_GATEWAY,
            retryable: true,
          })
        })
      },
    }

    const fallbackProvider: LlmProvider = {
      id: 'backup',
      displayName: 'Backup',
      listModels: () => [createModelInfo('backup', 'reliable')],
      async *stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        yield { type: 'message_start', model: req.modelId }
        yield { type: 'block_start', index: 0, blockType: 'thinking' }
        yield { type: 'thinking_delta', index: 0, thinking: 'plan' }
        yield { type: 'block_stop', index: 0 }
        yield { type: 'block_start', index: 1, blockType: 'text' }
        yield { type: 'text_delta', index: 1, text: 'ok-from-backup' }
        yield { type: 'block_stop', index: 1 }
        yield {
          type: 'block_start',
          index: 2,
          blockType: 'tool_use',
          toolUseId: 'call_fallback',
          toolName: 'core.get_time',
        }
        yield { type: 'tool_input_delta', index: 2, partialJson: '{"tz":"UTC"}' }
        yield { type: 'block_stop', index: 2 }
        yield {
          type: 'usage',
          usage: {
            uncachedInput: 100,
            cacheRead: 50,
            cacheWrite: 0,
            output: 25,
            reasoning: 10,
          },
        }
        yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
      },
    }

    const disposePrimary = llm.registerProvider(primaryProvider)
    llm.registerProvider(fallbackProvider)

    expect(llm.listModels().map((model) => model.id)).toEqual(['primary/fast', 'backup/reliable'])
    expect(llm.getModelInfo('backup/reliable')?.providerId).toBe('backup')
    expect(() => llm.registerProvider(primaryProvider)).toThrow(ElysiaError)

    let waterfallInterceptCount = 0
    kernel.root.events.on(
      LLM_STREAM_EVENT,
      async (_req: LlmStreamRequest, next: () => Promise<AsyncIterable<LlmStreamChunk>>) => {
        waterfallInterceptCount += 1
        return await next()
      },
    )

    const result = await llm.complete({
      modelId: 'primary/fast',
      fallbackModels: ['backup/reliable'],
      system: ['You are helpful.'],
      messages: [{ role: 'user', content: [{ type: ContentBlockType.TEXT, text: 'hello' }] }],
      signal: new AbortController().signal,
      metadata: { sessionId: 'sess-1', turnId: 'turn-1' },
    })

    expect(waterfallInterceptCount).toBe(1)
    expect(primaryCalls).toBe(2)
    expect(sleepDelays).toEqual([RETRY_AFTER_EXPECTED_MS])
    expect(result.finishReason).toBe(FinishReason.TOOL_USE)
    expect(result.content).toEqual([
      { type: ContentBlockType.THINKING, thinking: 'plan' },
      { type: ContentBlockType.TEXT, text: 'ok-from-backup' },
      {
        type: ContentBlockType.TOOL_USE,
        id: 'call_fallback',
        name: 'core.get_time',
        input: { tz: 'UTC' },
      },
    ])
    expect(result.usage).toEqual({
      uncachedInput: 100,
      cacheRead: 50,
      cacheWrite: 0,
      output: 25,
      reasoning: 10,
    })

    // Zero secrets may appear anywhere in emitted logs.
    const combinedLogs = capturedLogs.join('\n')
    expect(combinedLogs).not.toContain(TEST_SECRET_API_KEY)
    expect(combinedLogs).not.toContain(TEST_BEARER_TOKEN)
    expect(combinedLogs).not.toContain('superPass987')

    // Dispose primary and verify HTTP-date Retry-After & backoff helpers.
    disposePrimary()
    expect(llm.getModelInfo('primary/fast')).toBeUndefined()
    const httpDate = new Date(FIXED_NOW_MS + HTTP_DATE_DELAY_MS).toUTCString()
    expect(parseRetryAfterMs(httpDate, FIXED_NOW_MS)).toBe(HTTP_DATE_DELAY_MS)
    expect(computeRetryDelayMs(2, null, { baseDelayMs: 500, jitterRatio: 0 })).toBe(1_000)
  })

  it('never retries context overflow, enforces AbortSignal across waterfall, and aborts stream on provider unload', async () => {
    const { kernel } = createSilentKernel()
    await kernel
      .mountRootChild(RootChildGroup.CONTROL_PLANE, (ctx) => {
        new StubSecretConfigService(ctx, { 'llm.key': TEST_SECRET_API_KEY })
      })
      .await()

    const llm = new LlmService(kernel.root, {
      defaultMaxRetries: 2,
      sleep: async () => {},
    })

    let overflowCalls = 0
    llm.registerProvider({
      id: 'overflow',
      displayName: 'Overflow',
      listModels: () => [createModelInfo('overflow', 'small')],
      stream() {
        overflowCalls += 1
        return createFailingStream(
          () =>
            new ElysiaError({
              code: LlmErrorCode.CONTEXT_OVERFLOW,
              domain: ErrorDomain.AGENT,
              message: `Context overflow using ${TEST_SECRET_API_KEY} Authorization: Bearer ${TEST_BEARER_TOKEN}`,
              httpStatus: HTTP_STATUS_BAD_REQUEST,
              retryable: false,
              details: { rawAuth: `Bearer ${TEST_BEARER_TOKEN}` },
            }),
        )
      },
    })

    // Context overflow must NOT be retried/fallback AND must redact all secrets before throwing.
    let overflowError: unknown
    try {
      await llm.stream({
        modelId: 'overflow/small',
        fallbackModels: ['backup/other'],
        system: [],
        messages: [],
        signal: new AbortController().signal,
      })
    } catch (error: unknown) {
      overflowError = error
    }
    expect(overflowError).toBeInstanceOf(ElysiaError)
    expect((overflowError as ElysiaError).code).toBe(LlmErrorCode.CONTEXT_OVERFLOW)
    expect((overflowError as ElysiaError).message).not.toContain(TEST_SECRET_API_KEY)
    expect((overflowError as ElysiaError).message).not.toContain(TEST_BEARER_TOKEN)
    expect(JSON.stringify((overflowError as ElysiaError).details)).not.toContain(TEST_BEARER_TOKEN)
    expect(overflowCalls).toBe(1)

    // Middleware calling next() then aborting must still fail with abort AND call iterator.return().
    let isIteratorReturnCalled = false
    llm.registerProvider({
      id: 'primed',
      displayName: 'Primed',
      listModels: () => [createModelInfo('primed', 'v1')],
      stream(req) {
        let isFirst = true
        return {
          [Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
            return {
              async next(): Promise<IteratorResult<LlmStreamChunk>> {
                if (isFirst) {
                  isFirst = false
                  return { done: false, value: { type: 'message_start', model: req.modelId } }
                }
                return { done: true, value: undefined }
              },
              async return(): Promise<IteratorResult<LlmStreamChunk>> {
                isIteratorReturnCalled = true
                return { done: true, value: undefined }
              },
            }
          },
        }
      },
    })

    const abortController = new AbortController()
    kernel.root.events.on(
      LLM_STREAM_EVENT,
      async (_req: LlmStreamRequest, next: () => Promise<AsyncIterable<LlmStreamChunk>>) => {
        const innerStream = await next()
        abortController.abort(new Error(`canceled-in-middleware ${TEST_SECRET_API_KEY}`))
        return innerStream
      },
    )

    let abortError: unknown
    try {
      await llm.stream({
        modelId: 'primed/v1',
        system: [],
        messages: [],
        signal: abortController.signal,
      })
    } catch (error: unknown) {
      abortError = error
    }
    expect(abortError).toBeInstanceOf(Error)
    expect((abortError as Error).message).toContain('canceled-in-middleware')
    expect((abortError as Error).message).not.toContain(TEST_SECRET_API_KEY)
    expect(isIteratorReturnCalled).toBe(true)

    // Verify ConfigService type compatibility for SecretRedactor wiring.
    const resolvedConfig = kernel.root.get('config', true) as ConfigService | undefined
    expect(resolvedConfig?.getSecret('llm.key')).toBe(TEST_SECRET_API_KEY)
  })

  it('does not leak ghost providers when registerProvider is called on a disposed fiber context', async () => {
    const { kernel } = createSilentKernel()
    await kernel
      .mountRootChild(RootChildGroup.CONTROL_PLANE, (ctx) => {
        new StubSecretConfigService(ctx, {})
      })
      .await()

    const llmFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, {
      defaultMaxRetries: 0,
      sleep: async () => {},
    })
    await llmFiber.await()

    let capturedChildLlm!: LlmService
    const childFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, {
      name: 'test-disposed-provider-caller',
      inject: ['llm'],
      apply(ctx) {
        capturedChildLlm = ctx.get('llm', true) as LlmService
      },
    })
    await childFiber.await()
    await childFiber.dispose()

    expect(() =>
      capturedChildLlm.registerProvider({
        id: 'ghost-vendor',
        displayName: 'Ghost',
        listModels: () => [createModelInfo('ghost-vendor', 'v1')],
        stream: () => createFailingStream(() => new Error('unused')),
      }),
    ).toThrow(expect.objectContaining({ code: KernelErrorCode.INACTIVE_EFFECT }))

    const activeLlm = kernel.root.get('llm', true) as LlmService
    expect(activeLlm.getModelInfo('ghost-vendor/v1')).toBeUndefined()
    expect(activeLlm.listModels()).toEqual([])
  })

  it('auto-unregisters provider and aborts active stream when registering plugin fiber unloads', async () => {
    const { kernel } = createSilentKernel()
    await kernel
      .mountRootChild(RootChildGroup.CONTROL_PLANE, (ctx) => {
        new StubSecretConfigService(ctx, {})
      })
      .await()

    const llmFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, {
      defaultMaxRetries: 0,
      sleep: async () => {},
    })
    await llmFiber.await()

    let resolveStarted!: () => void
    const streamStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve
    })
    const providerPluginFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, {
      name: 'test-transient-provider',
      inject: ['llm'],
      apply(ctx) {
        const llmService = ctx.get('llm', true) as LlmService
        llmService.registerProvider({
          id: 'ephemeral-vendor',
          displayName: 'Ephemeral Vendor',
          listModels: () => [createModelInfo('ephemeral-vendor', 'live')],
          async *stream(req) {
            yield { type: 'message_start', model: req.modelId }
            resolveStarted()
            await new Promise<void>((_resolve, reject) => {
              req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true })
            })
          },
        })
      },
    })
    await providerPluginFiber.await()

    const activeLlm = kernel.root.get('llm', true) as LlmService
    expect(activeLlm.getModelInfo('ephemeral-vendor/live')?.providerId).toBe('ephemeral-vendor')

    const liveStream = await activeLlm.stream({
      modelId: 'ephemeral-vendor/live',
      system: [],
      messages: [],
      signal: new AbortController().signal,
    })
    const iterator = liveStream[Symbol.asyncIterator]()
    const firstChunk = await iterator.next()
    expect(firstChunk.value).toEqual({ type: 'message_start', model: 'ephemeral-vendor/live' })

    const nextChunkPromise = iterator.next()
    await streamStarted
    await providerPluginFiber.dispose()

    await expect(nextChunkPromise).rejects.toMatchObject({ code: LlmErrorCode.ABORTED })
    expect(activeLlm.getModelInfo('ephemeral-vendor/live')).toBeUndefined()
  })
})
