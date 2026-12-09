import {
  AGENT_EVENT_APPENDED_EVENT,
  AgentEventName,
  type AgentEventRecord,
  AgentEventType,
  type AgentTurnDeltaEvent,
  ContentBlockType,
  FinishReason,
} from '@elysia-ai/agent'
import { createRootContext, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { type BotCapabilities, type ChannelTarget, ProtocolErrorCode } from '@elysia-ai/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  chunkMarkdownForIm,
  createChannelRateLimiter,
  createChannelStreamProjector,
  createStreamHub,
  deriveEventStatusRank,
  FusionErrorCode,
  StatusRank,
  StatusUpdateOutcomeStatus,
} from '../src/index.ts'

const BASE_TIME_MS = 1_700_000_000_000
const RATE_INTERVAL_MS = 1_000
const RATE_BURST_SIZE = 3
const RATE_RETRY_AFTER_MS = 5_000
const CHUNK_BUDGET_1000 = 1_000
const CODE_TARGET_LENGTH = 2_500
const SMALL_CHUNK_BUDGET = 60
const MIN_CHUNK_BUDGET = 32
const WIDE_FENCE_LEN = 40
const TINY_CAPABILITY_CHUNK = 16
const PATHOLOGICAL_INFO_LENGTH = 120
const EDIT_THROTTLE_MS = 700
const DELTA_THROTTLE_MS = 500
const DELTA_STEP_WITHIN_WINDOW_MS = 100
const DELTA_STEP_PAST_WINDOW_MS = 550
const STREAM_EVENT_SEQ_WORKING_1 = 5
const STREAM_EVENT_SEQ_WORKING_2 = 6
const STREAM_EVENT_SEQ_DONE = 10

const ONEBOT_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 4_500,
  safeChunkLength: 1_500,
  recommendedRatePerSec: 3,
})

const TELEGRAM_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: true,
  minEditIntervalMs: 500,
  nativeQuote: true,
  nativeThread: true,
  nativeButtons: true,
  nativeMarkdown: true,
  maxTextLength: 4_096,
  safeChunkLength: 3_500,
  recommendedRatePerSec: 5,
})

function createTarget(channelId: string): ChannelTarget {
  return {
    platform: 'onebot',
    botId: 'bot-1',
    channelId,
    guildId: channelId,
    isDirect: false,
  }
}

function createEventRecord(
  sessionId: string,
  turnId: string,
  seq: number,
  type: AgentEventType,
  payload: Readonly<Record<string, unknown>> = {},
): AgentEventRecord {
  return Object.freeze({
    sessionId,
    seq,
    turnId,
    stepId: null,
    type,
    surface: 'append',
    ignorable: 0,
    payload,
    createdAt: BASE_TIME_MS + seq,
  })
}

function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolveFn!: () => void
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve
  })
  return { promise, resolve: resolveFn }
}

function countBalancedCodeFences(
  chunk: string,
  marker: string,
): {
  readonly openCount: number
  readonly closeCount: number
} {
  let isOpen = false
  let openCount = 0
  let closeCount = 0
  for (const line of chunk.split('\n')) {
    const trimmed = line.trim()
    if (!isOpen && trimmed.startsWith(marker)) {
      isOpen = true
      openCount += 1
      continue
    }
    if (isOpen && trimmed === marker) {
      isOpen = false
      closeCount += 1
    }
  }
  return { openCount, closeCount }
}

function stripFenceLines(chunk: string, openLine: string, closeLine: string): string {
  return chunk
    .split('\n')
    .filter((line) => line !== openLine && line !== closeLine)
    .join('\n')
}

afterEach(() => {
  vi.useRealTimers()
})

describe('StreamHub (Promise.allSettled fault isolation & monotonic status rank)', () => {
  it('isolates synchronous throws and async rejections without blocking healthy subscribers', async () => {
    const warnings: unknown[] = []
    const hub = createStreamHub({
      logger: {
        warn(details) {
          warnings.push(details)
        },
      },
    })
    const root = createRootContext()
    const detach = hub.attach(root)

    const receivedByHealthy: number[] = []
    const receivedByGlobal: number[] = []
    const slowGate = createDeferred()

    hub.subscribe('sess-1', {
      id: 'sub-sync-throw',
      onEvent() {
        throw new Error('sync boom')
      },
    })
    hub.subscribe('sess-1', {
      id: 'sub-async-reject',
      async onEvent() {
        throw new Error('async boom')
      },
    })
    hub.subscribe('sess-1', {
      id: 'sub-slow',
      async onEvent(event) {
        await slowGate.promise
        receivedByHealthy.push(event.seq)
      },
    })
    hub.subscribe('sess-1', {
      id: 'sub-fast',
      onEvent(event) {
        receivedByHealthy.push(event.seq * 10)
      },
    })
    hub.subscribe('sess-2', {
      id: 'sub-other-session',
      onEvent() {
        throw new Error('must never receive sess-1 events')
      },
    })
    hub.subscribeGlobal({
      id: 'sub-global-webui',
      onEvent(event) {
        receivedByGlobal.push(event.seq)
      },
    })

    const publishPromise = hub.publish(
      createEventRecord('sess-1', 'turn-1', 1, AgentEventType.TURN_STARTED),
    )
    slowGate.resolve()
    const report = await publishPromise

    expect(report.deliveredCount).toBe(3)
    expect(report.failedCount).toBe(2)
    expect(report.failedSubscriberIds).toEqual(['sub-sync-throw', 'sub-async-reject'])
    expect(receivedByHealthy).toEqual([10, 1])
    expect(receivedByGlobal).toEqual([1])
    expect(warnings).toHaveLength(2)

    // Verify Cordis event bridge works and unsubscribes cleanly.
    root.emit(
      AGENT_EVENT_APPENDED_EVENT,
      createEventRecord('sess-1', 'turn-1', 2, AgentEventType.TURN_COMPLETED),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(receivedByGlobal).toEqual([1, 2])

    detach()
    await hub.drainAndClose()
    expect(hub.isClosed).toBe(true)
  })

  it('rejects rank regression and supersedes stale queued updates under concurrent out-of-order races', async () => {
    const hub = createStreamHub()
    const appliedContents: string[] = []
    const workingStarted = createDeferred()
    const slowWorkingGate = createDeferred()

    // Case 1: slow working(1) starts in-flight, queued working(1, seq=6) and done(2, seq=10) arrive concurrently.
    const slowWorkingPromise = hub.submitAnchorUpdate('sess-1:turn-1', {
      rank: StatusRank.WORKING,
      seq: STREAM_EVENT_SEQ_WORKING_1,
      content: 'thinking step 1...',
      apply: async (content) => {
        workingStarted.resolve()
        await slowWorkingGate.promise
        appliedContents.push(content)
      },
    })
    await workingStarted.promise

    const supersededWorkingPromise = hub.submitAnchorUpdate('sess-1:turn-1', {
      rank: StatusRank.WORKING,
      seq: STREAM_EVENT_SEQ_WORKING_2,
      content: 'thinking step 2...',
      apply: (content) => {
        appliedContents.push(content)
      },
    })
    const donePromise = hub.submitAnchorUpdate('sess-1:turn-1', {
      rank: StatusRank.DONE,
      seq: STREAM_EVENT_SEQ_DONE,
      content: 'Final Answer!',
      apply: (content) => {
        appliedContents.push(content)
      },
    })

    slowWorkingGate.resolve()
    const [slowOutcome, supersededOutcome, doneOutcome] = await Promise.all([
      slowWorkingPromise,
      supersededWorkingPromise,
      donePromise,
    ])

    expect(slowOutcome.status).toBe(StatusUpdateOutcomeStatus.APPLIED)
    expect(supersededOutcome.status).toBe(StatusUpdateOutcomeStatus.DROPPED_STALE)
    expect(doneOutcome.status).toBe(StatusUpdateOutcomeStatus.APPLIED)
    // Terminal card content is strictly 'Final Answer!' and intermediate superseded step was skipped.
    expect(appliedContents).toEqual(['thinking step 1...', 'Final Answer!'])

    // Case 1b: same-tick working(1) + done(2) preempts unstarted working(1) completely.
    const preemptedLog: string[] = []
    const [preemptedWorking, immediateDone] = await Promise.all([
      hub.submitAnchorUpdate('sess-1:turn-preempt', {
        rank: StatusRank.WORKING,
        seq: 1,
        content: 'unstarted working',
        apply: (content) => {
          preemptedLog.push(content)
        },
      }),
      hub.submitAnchorUpdate('sess-1:turn-preempt', {
        rank: StatusRank.DONE,
        seq: 2,
        content: 'Immediate Final',
        apply: (content) => {
          preemptedLog.push(content)
        },
      }),
    ])
    expect(preemptedWorking.status).toBe(StatusUpdateOutcomeStatus.DROPPED_STALE)
    expect(immediateDone.status).toBe(StatusUpdateOutcomeStatus.APPLIED)
    expect(preemptedLog).toEqual(['Immediate Final'])

    // Case 2: delayed working(1) or waiting(0) arriving AFTER done(2) is dropped immediately.
    const lateWorking = await hub.submitAnchorUpdate('sess-1:turn-1', {
      rank: StatusRank.WORKING,
      seq: STREAM_EVENT_SEQ_DONE + 1,
      content: 'stale working overwrite',
      apply: (content) => {
        appliedContents.push(content)
      },
    })
    const lateWaiting = await hub.submitAnchorUpdate('sess-1:turn-1', {
      rank: StatusRank.WAITING,
      seq: STREAM_EVENT_SEQ_DONE + 2,
      content: 'stale waiting overwrite',
      apply: (content) => {
        appliedContents.push(content)
      },
    })
    const duplicateDone = await hub.submitAnchorUpdate('sess-1:turn-1', {
      rank: StatusRank.DONE,
      seq: STREAM_EVENT_SEQ_DONE,
      content: 'duplicate done',
      apply: (content) => {
        appliedContents.push(content)
      },
    })

    expect(lateWorking.status).toBe(StatusUpdateOutcomeStatus.DROPPED_STALE)
    expect(lateWaiting.status).toBe(StatusUpdateOutcomeStatus.DROPPED_STALE)
    expect(duplicateDone.status).toBe(StatusUpdateOutcomeStatus.DROPPED_STALE)
    expect(appliedContents).toEqual(['thinking step 1...', 'Final Answer!'])
    expect(hub.getAnchorRank('sess-1:turn-1')).toBe(StatusRank.DONE)

    expect(deriveEventStatusRank(AgentEventType.INBOX_ENQUEUED)).toBe(StatusRank.WAITING)
    expect(deriveEventStatusRank(AgentEventType.TOOL_CALL)).toBe(StatusRank.WORKING)
    expect(deriveEventStatusRank(AgentEventType.TURN_COMPLETED)).toBe(StatusRank.DONE)
    expect(deriveEventStatusRank(AgentEventType.USER_MESSAGE)).toBeNull()

    await hub.drainAndClose()
    const closedOutcome = await hub.submitAnchorUpdate('sess-1:turn-2', {
      rank: StatusRank.DONE,
      seq: 1,
      content: 'after close',
      apply: () => {},
    })
    expect(closedOutcome.status).toBe(StatusUpdateOutcomeStatus.DROPPED_CLOSED)
  })
})

describe('chunkMarkdownForIm (Markdown fenced code block state machine)', () => {
  it('splits a 2500-char TypeScript code block into balanced fenced chunks within 1000 chars', () => {
    const codeLines: string[] = []
    let totalChars = 0
    let lineNo = 1
    while (totalChars < CODE_TARGET_LENGTH) {
      const line = `export const lineValue${String(lineNo)} = "segment_${String(lineNo).padStart(4, '0')}_payload";`
      codeLines.push(line)
      totalChars += line.length + 1
      lineNo += 1
    }
    const rawCode = codeLines.join('\n')
    const markdown = `\`\`\`ts\n${rawCode}\n\`\`\``

    const chunks = chunkMarkdownForIm(markdown, { maxChars: CHUNK_BUDGET_1000 })
    expect(chunks.length).toBeGreaterThanOrEqual(3)

    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(CHUNK_BUDGET_1000)
      const counts = countBalancedCodeFences(chunk, '```')
      expect(counts.openCount).toBe(1)
      expect(counts.closeCount).toBe(1)
      expect(chunk.startsWith('```ts\n')).toBe(true)
      expect(chunk.endsWith('\n```')).toBe(true)
    }

    const reconstructed = chunks.map((chunk) => stripFenceLines(chunk, '```ts', '```')).join('\n')
    expect(reconstructed).toBe(rawCode)
  })

  it('handles tilde fences, nested backticks, prose before fence, single-line overflow, and pathological headers', () => {
    // 1) Prose right before a code fence must not leave an empty ```py\n``` stub.
    const prosePlusCode = `${'A'.repeat(48)}\n\`\`\`py\nprint("hello world from python")\n\`\`\``
    const proseChunks = chunkMarkdownForIm(prosePlusCode, { maxChars: SMALL_CHUNK_BUDGET })
    expect(proseChunks).toHaveLength(2)
    expect(proseChunks[0]).toBe('A'.repeat(48))
    expect(proseChunks[1]).toBe('```py\nprint("hello world from python")\n```')

    // 2) Tilde fences & nested 3-backtick content inside a 4-backtick block.
    const tildeBlock = `~~~python\n${'x = 1234567890\n'.repeat(8)}~~~`
    const tildeChunks = chunkMarkdownForIm(tildeBlock, { maxChars: SMALL_CHUNK_BUDGET })
    expect(tildeChunks.length).toBeGreaterThan(1)
    for (const chunk of tildeChunks) {
      expect(chunk.length).toBeLessThanOrEqual(SMALL_CHUNK_BUDGET)
      const counts = countBalancedCodeFences(chunk, '~~~')
      expect(counts.openCount).toBe(1)
      expect(counts.closeCount).toBe(1)
    }

    // 3) Single oversized code line + emoji surrogate boundary + inline ```span```.
    const inlineAndSingleLine = `Inline \`\`\`code\`\`\` works.\n\`\`\`txt\n${'😀'.repeat(40)}\n\`\`\``
    const singleLineChunks = chunkMarkdownForIm(inlineAndSingleLine, {
      maxChars: SMALL_CHUNK_BUDGET,
    })
    for (const chunk of singleLineChunks) {
      expect(chunk.length).toBeLessThanOrEqual(SMALL_CHUNK_BUDGET)
      expect(chunk.isWellFormed()).toBe(true)
    }

    // 4) Pathological long fence info string AND ultra-wide delimiter (> maxChars) strictly respect maxChars.
    const longInfo = `\`\`\`${'a'.repeat(PATHOLOGICAL_INFO_LENGTH)}\nconst ok = true;\n\`\`\``
    const boundedChunks = chunkMarkdownForIm(longInfo, { maxChars: SMALL_CHUNK_BUDGET })
    for (const chunk of boundedChunks) {
      expect(chunk.length).toBeLessThanOrEqual(SMALL_CHUNK_BUDGET)
    }

    const wideFence = `${'`'.repeat(WIDE_FENCE_LEN)}ts\nconst x = 1\n${'`'.repeat(WIDE_FENCE_LEN)}`
    const wideFenceChunks = chunkMarkdownForIm(wideFence, { maxChars: MIN_CHUNK_BUDGET })
    expect(wideFenceChunks.length).toBeGreaterThan(1)
    for (const chunk of wideFenceChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MIN_CHUNK_BUDGET)
    }

    const indentedWideFence = `   ${'`'.repeat(14)}\nconst y = 2\n${'`'.repeat(14)}`
    const indentedWideChunks = chunkMarkdownForIm(indentedWideFence, { maxChars: MIN_CHUNK_BUDGET })
    for (const chunk of indentedWideChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MIN_CHUNK_BUDGET)
    }

    // 5) Invalid maxChars fails fast with structured error.
    expect(() => chunkMarkdownForIm('hello', { maxChars: 10 })).toThrowError(ElysiaError)
    try {
      chunkMarkdownForIm('hello', { maxChars: 10 })
    } catch (error: unknown) {
      expect(ElysiaError.is(error) && error.code === FusionErrorCode.INVALID_CONFIG).toBe(true)
    }
  })
})

describe('ChannelRateLimiter & ChannelStreamProjector', () => {
  it('enforces per-channel burst + steady pacing, 429 cooldown deferral, and AbortSignal cancellation', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(BASE_TIME_MS)

    const limiter = createChannelRateLimiter({
      minIntervalMsPerChannel: RATE_INTERVAL_MS,
      burstSize: RATE_BURST_SIZE,
    })
    const targetA = createTarget('group-a')
    const targetB = createTarget('group-b')

    const completedAt: number[] = []
    for (let idx = 0; idx < RATE_BURST_SIZE; idx += 1) {
      await limiter.acquire(targetA)
      completedAt.push(Date.now() - BASE_TIME_MS)
    }
    expect(completedAt).toEqual([0, 0, 0])

    // 4th send waits 1000ms; cancelled 5th waiter aborts immediately without blocking 6th.
    const fourth = limiter.acquire(targetA).then(() => completedAt.push(Date.now() - BASE_TIME_MS))
    const cancelController = new AbortController()
    const cancelled = limiter.acquire(targetA, cancelController.signal)
    cancelController.abort(new Error('caller cancelled'))
    await expect(cancelled).rejects.toThrow('caller cancelled')

    // Trigger 429 PROTO_RATE_LIMITED cooldown on group-a -> pauses group-a but NOT group-b.
    const rateLimitedError = new ElysiaError({
      code: ProtocolErrorCode.RATE_LIMITED,
      domain: ErrorDomain.PROTOCOL,
      message: 'too many requests',
      httpStatus: 429,
      details: { retryAfterMs: RATE_RETRY_AFTER_MS },
    })
    await expect(
      limiter.schedule(targetB, async () => {
        throw rateLimitedError
      }),
    ).rejects.toBe(rateLimitedError)

    vi.advanceTimersByTime(RATE_INTERVAL_MS)
    await fourth
    expect(completedAt).toEqual([0, 0, 0, RATE_INTERVAL_MS])

    let resumedAt = -1
    const afterCooldown = limiter.acquire(targetB).then(() => {
      resumedAt = Date.now() - BASE_TIME_MS
    })
    vi.advanceTimersByTime(RATE_RETRY_AFTER_MS - RATE_INTERVAL_MS - 1)
    await Promise.resolve()
    expect(resumedAt).toBe(-1)

    vi.advanceTimersByTime(1)
    await afterCooldown
    expect(resumedAt).toBe(RATE_RETRY_AFTER_MS)

    const waitingBeforeClear = limiter.acquire(targetB)
    limiter.clear()
    await expect(waitingBeforeClear).rejects.toMatchObject({
      code: FusionErrorCode.RATE_LIMITER_CLOSED,
    })
  })

  it('projects non-editable IM replies in balanced chunks and edits/falls back on editable platforms', async () => {
    const hub = createStreamHub()
    const limiter = createChannelRateLimiter({
      minIntervalMsPerChannel: 100,
      burstSize: 10,
    })

    // 1) OneBot (streamingEdit: false): ignores tool spam, merges length continuation, chunks code block.
    const onebotChunks: string[] = []
    const onebotProjector = createChannelStreamProjector({
      sessionId: 'sess-onebot',
      target: createTarget('qq-group-1'),
      capabilities: ONEBOT_CAPABILITIES,
      streamHub: hub,
      rateLimiter: limiter,
      chunkMaxChars: SMALL_CHUNK_BUDGET,
      sendOutbound: async (_target, content) => {
        onebotChunks.push(String(content))
        return { cancelled: false, messageIds: [`m-${String(onebotChunks.length)}`] }
      },
    })
    hub.subscribe('sess-onebot', onebotProjector)

    await hub.publish(
      createEventRecord('sess-onebot', 't-1', 1, AgentEventType.TOOL_CALL, {
        toolName: 'core.get_time',
      }),
    )
    expect(onebotChunks).toHaveLength(0)

    await hub.publish(
      createEventRecord('sess-onebot', 't-1', 2, AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: '```ts\nconst a = 1;\nconst b = 2;\n' }],
        finishReason: FinishReason.LENGTH,
      }),
    )
    await hub.publish(
      createEventRecord('sess-onebot', 't-1', 3, AgentEventType.ASSISTANT_MESSAGE, {
        content: [
          {
            type: ContentBlockType.TEXT,
            text: 'const c = 3;\nconst d = 4;\nconst e = 5;\n```',
          },
        ],
        finishReason: FinishReason.STOP,
      }),
    )
    await hub.publish(createEventRecord('sess-onebot', 't-1', 4, AgentEventType.TURN_COMPLETED))

    expect(onebotChunks.length).toBeGreaterThanOrEqual(2)
    for (const chunk of onebotChunks) {
      expect(chunk.length).toBeLessThanOrEqual(SMALL_CHUNK_BUDGET)
      expect(countBalancedCodeFences(chunk, '```')).toEqual({ openCount: 1, closeCount: 1 })
    }

    // 2) Telegram (streamingEdit: true): sends working card, then falls back to send if edit fails.
    const tgSent: string[] = []
    let editAttempts = 0
    let nowMs = BASE_TIME_MS
    const tgProjector = createChannelStreamProjector({
      sessionId: 'sess-tg',
      target: createTarget('tg-chat-1'),
      capabilities: TELEGRAM_CAPABILITIES,
      streamHub: hub,
      rateLimiter: limiter,
      editThrottleMs: EDIT_THROTTLE_MS,
      now: () => nowMs,
      sendOutbound: async (_target, content) => {
        tgSent.push(String(content))
        return { cancelled: false, messageIds: [`tg-${String(tgSent.length)}`] }
      },
      editOutbound: async () => {
        editAttempts += 1
        throw new Error('message was deleted by moderator')
      },
    })
    hub.subscribe('sess-tg', tgProjector)

    await hub.publish(
      createEventRecord('sess-tg', 't-2', 1, AgentEventType.TOOL_CALL, {
        toolName: 'core.web_fetch',
      }),
    )
    nowMs += EDIT_THROTTLE_MS + 1
    await hub.publish(
      createEventRecord('sess-tg', 't-2', 2, AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Done fetching summary.' }],
        finishReason: FinishReason.STOP,
      }),
    )
    await hub.publish(createEventRecord('sess-tg', 't-2', 3, AgentEventType.TURN_COMPLETED))

    expect(editAttempts).toBe(1)
    expect(tgSent).toEqual(['🔧 Running core.web_fetch...', 'Done fetching summary.'])

    // 3) Low safeChunkLength (< 32) clamps cleanly to MIN_VALID_CHUNK_CHARS instead of throwing.
    const tinySent: string[] = []
    const tinyProjector = createChannelStreamProjector({
      sessionId: 'sess-tiny',
      target: createTarget('tiny-chat'),
      capabilities: { ...ONEBOT_CAPABILITIES, safeChunkLength: TINY_CAPABILITY_CHUNK },
      streamHub: hub,
      rateLimiter: limiter,
      sendOutbound: async (_target, content) => {
        tinySent.push(String(content))
        return { cancelled: false, messageIds: [`tiny-${String(tinySent.length)}`] }
      },
    })
    hub.subscribe('sess-tiny', tinyProjector)
    await hub.publish(
      createEventRecord('sess-tiny', 't-3', 1, AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'hello from tiny capability channel' }],
        finishReason: FinishReason.STOP,
      }),
    )
    await hub.publish(createEventRecord('sess-tiny', 't-3', 2, AgentEventType.TURN_COMPLETED))
    expect(tinySent.length).toBeGreaterThanOrEqual(1)
    for (const piece of tinySent) {
      expect(piece.length).toBeLessThanOrEqual(MIN_CHUNK_BUDGET)
    }

    await hub.drainAndClose()
    limiter.clear()
  })

  it('streams throttled in-place draft edits on agent/turn-delta, enforces WORKING < DONE monotonicity, and skips non-editable platforms', async () => {
    const root = createRootContext()
    const hub = createStreamHub()
    const detach = hub.attach(root)
    const limiter = createChannelRateLimiter({
      minIntervalMsPerChannel: 100,
      burstSize: 20,
    })

    let nowMs = BASE_TIME_MS
    const tgSent: string[] = []
    const tgEdited: Array<{ readonly messageId: string; readonly content: string }> = []
    const tgProjector = createChannelStreamProjector({
      sessionId: 'sess-delta-tg',
      target: createTarget('tg-delta-chat'),
      capabilities: TELEGRAM_CAPABILITIES,
      streamHub: hub,
      rateLimiter: limiter,
      editThrottleMs: DELTA_THROTTLE_MS,
      now: () => nowMs,
      sendOutbound: async (_target, content) => {
        tgSent.push(String(content))
        return { cancelled: false, messageIds: [`tg-draft-${String(tgSent.length)}`] }
      },
      editOutbound: async (_target, messageId, content) => {
        tgEdited.push({ messageId, content: String(content) })
      },
    })
    const offTg = hub.subscribe('sess-delta-tg', tgProjector)

    // Fault isolation: sibling throwing onDelta must never disrupt healthy projector.
    const offFaulty = hub.subscribe('sess-delta-tg', {
      id: 'sub-delta-boom',
      onEvent() {},
      onDelta() {
        throw new Error('delta subscriber boom')
      },
    })

    // Non-editable OneBot projector must ignore all turn-delta events and only send on TURN_COMPLETED.
    const onebotSent: string[] = []
    const onebotProjector = createChannelStreamProjector({
      sessionId: 'sess-delta-qq',
      target: createTarget('qq-delta-chat'),
      capabilities: ONEBOT_CAPABILITIES,
      streamHub: hub,
      rateLimiter: limiter,
      now: () => nowMs,
      sendOutbound: async (_target, content) => {
        onebotSent.push(String(content))
        return { cancelled: false, messageIds: [`qq-${String(onebotSent.length)}`] }
      },
    })
    const offQq = hub.subscribe('sess-delta-qq', onebotProjector)

    const emitDelta = async (sessionId: string, text: string): Promise<void> => {
      const deltaEvent: AgentTurnDeltaEvent = Object.freeze({
        sessionId,
        turnId: 'turn-stream-1',
        stepId: 'step-1',
        chunk: { type: 'text_delta' as const, index: 0, text },
      })
      await hub.publishDelta(deltaEvent)
    }

    // 1) Editable platform: t=0 sends draft; t+100 throttled; t+650 edits in-place; t+750 throttled; DONE edits final.
    await emitDelta('sess-delta-tg', 'Hello')
    nowMs += DELTA_STEP_WITHIN_WINDOW_MS
    await emitDelta('sess-delta-tg', ' world')
    nowMs += DELTA_STEP_PAST_WINDOW_MS
    await emitDelta('sess-delta-tg', ', Elysia')
    nowMs += DELTA_STEP_WITHIN_WINDOW_MS
    await emitDelta('sess-delta-tg', '!')

    expect(tgSent).toEqual(['Hello'])
    expect(tgEdited).toEqual([{ messageId: 'tg-draft-1', content: 'Hello world, Elysia' }])

    // Emit authoritative ASSISTANT_MESSAGE + TURN_COMPLETED via Cordis bridge.
    root.emit(
      AGENT_EVENT_APPENDED_EVENT,
      createEventRecord('sess-delta-tg', 'turn-stream-1', 1, AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Hello world, Elysia!' }],
        finishReason: FinishReason.STOP,
      }),
    )
    root.emit(
      AGENT_EVENT_APPENDED_EVENT,
      createEventRecord('sess-delta-tg', 'turn-stream-1', 2, AgentEventType.TURN_COMPLETED),
    )
    await hub.publish(
      createEventRecord('sess-delta-tg', 'turn-stream-1', 3, AgentEventType.TURN_COMPLETED),
    )
    expect(tgEdited).toEqual([
      { messageId: 'tg-draft-1', content: 'Hello world, Elysia' },
      { messageId: 'tg-draft-1', content: 'Hello world, Elysia!' },
    ])

    // Late/delayed delta AFTER DONE must be dropped strictly (WORKING(1) < DONE(2)).
    nowMs += DELTA_STEP_PAST_WINDOW_MS
    await emitDelta('sess-delta-tg', ' late regression')
    expect(tgEdited).toHaveLength(2)

    // 2) Non-editable platform: zero sends during delta bursts; single chunked send at TURN_COMPLETED.
    await emitDelta('sess-delta-qq', 'Chunk A ')
    nowMs += DELTA_STEP_PAST_WINDOW_MS
    await emitDelta('sess-delta-qq', 'Chunk B')
    expect(onebotSent).toHaveLength(0)

    await hub.publish(
      createEventRecord('sess-delta-qq', 'turn-stream-1', 1, AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Chunk A Chunk B' }],
        finishReason: FinishReason.STOP,
      }),
    )
    await hub.publish(
      createEventRecord('sess-delta-qq', 'turn-stream-1', 2, AgentEventType.TURN_COMPLETED),
    )
    expect(onebotSent).toEqual(['Chunk A Chunk B'])

    // Cordis agent/turn-delta listener wiring smoke check.
    const observedViaBridge: string[] = []
    const offBridgeObserver = hub.subscribe('sess-bridge-delta', {
      id: 'bridge-observer',
      onEvent() {},
      onDelta(evt) {
        if (evt.chunk.type === 'text_delta') observedViaBridge.push(evt.chunk.text)
      },
    })
    root.emit(AgentEventName.TURN_DELTA, {
      sessionId: 'sess-bridge-delta',
      turnId: 't-bridge',
      stepId: 's-bridge',
      chunk: { type: 'text_delta', index: 0, text: 'via-cordis' },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(observedViaBridge).toEqual(['via-cordis'])

    offBridgeObserver()
    offFaulty()
    offTg()
    offQq()
    detach()
    await hub.drainAndClose()
    limiter.clear()
  })
})
