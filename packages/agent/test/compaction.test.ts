import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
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
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { TokenMeter } from '../src/llm/token-meter.ts'
import { ContentBlockType, LlmErrorCode, type LlmMessage } from '../src/llm/types.ts'
import { AgentErrorCode } from '../src/loop/types.ts'
import {
  CircuitBreakerTripReason,
  CompactionEngine,
  CompactionKind,
  type CompactionSummaryRequest,
  findSafeCompactionBoundary,
  isContextOverflowError,
  isToolPairingSplitValid,
  microcompactEvents,
  RapidRefillCircuitBreaker,
} from '../src/memory/compaction.ts'
import {
  DEFAULT_SPILL_THRESHOLD_BYTES,
  DEFAULT_SPILL_TTL_MS,
  SPILL_WRITE_FAILED_MARKER,
  SpillErrorCode,
  SpillStore,
} from '../src/memory/spill.ts'
import { deriveMessages } from '../src/session/projection.ts'
import { createSessionDbHandle, EventAppender } from '../src/session/store.ts'
import { type AgentEventRecord, AgentEventType } from '../src/session/types.ts'

const FIXED_NOW_MS = Date.UTC(2026, 11, 8, 12, 0, 0)
const ONE_DAY_MS = 24 * 60 * 60 * 1_000
const FIFTEEN_DAYS_MS = 15 * ONE_DAY_MS
const SIXTY_FOUR_KIB_CHARS = 65_536
const MAX_INLINE_EVENT_PAYLOAD_BYTES = 4_096
const PAGE_READ_BYTES = 4_096
const SMALL_PAGE_READ_BYTES = 17
const LONG_DIALOGUE_TURNS = 100
const LONG_DIALOGUE_CONTEXT_WINDOW = 2_400
const TOOL_EVERY_N_TURNS = 3
const SPILL_EVERY_N_TURNS = 10
const REACTIVE_TRIGGER_TURN = 50
const LARGE_INLINE_TOOL_CHARS = 1_400
const MICROCOMPACT_INLINE_LIMIT = 256
const OVERSIZED_SPILL_CHUNK_REPEAT = 4_500
const WRITABLE_MODE = 0o600
const HTTP_STATUS_UNPROCESSABLE = 422
const FAKE_SYMLINK_UUID = '0196f8b1-3a00-7000-8000-000000000099'
const TEST_MODEL_ID = 'anthropic/claude-sonnet-4-5'

const activeConnections: SqliteConnectionHandle[] = []
const tempDirs: string[] = []

async function makeTreeWritable(dirPath: string): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      await makeTreeWritable(fullPath)
    } else {
      await chmod(fullPath, WRITABLE_MODE).catch(() => {})
    }
  }
}

async function createTempDir(prefix: string): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dirPath)
  return dirPath
}

async function createStoreHarness(nowFn: () => number = () => FIXED_NOW_MS): Promise<{
  readonly appender: EventAppender
  readonly sessionId: string
}> {
  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  activeConnections.push(connection)
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
  })
  await runner.migrateToLatest()

  const appender = new EventAppender({
    db: createSessionDbHandle(connection.kysely),
    now: nowFn,
  })
  const session = await appender.createSession({
    conversationKey: 'cli:local:compaction-test',
    platform: 'cli',
    botId: 'local',
    channelId: 'compact-ch',
    modelId: TEST_MODEL_ID,
  })
  return { appender, sessionId: session.id }
}

function assertProjectedToolPairingIntact(messages: readonly LlmMessage[]): void {
  const expectedResultIds = new Set<string>()
  for (const message of messages) {
    const seenUses: string[] = []
    const seenResults: string[] = []
    for (const block of message.content) {
      if (block.type === ContentBlockType.TOOL_USE) seenUses.push(block.id)
      if (block.type === ContentBlockType.TOOL_RESULT) seenResults.push(block.toolUseId)
    }
    if (seenResults.length > 0) {
      for (const resultId of seenResults) {
        expect(expectedResultIds.has(resultId)).toBe(true)
        expectedResultIds.delete(resultId)
      }
      expect(expectedResultIds.size).toBe(0)
    } else if (expectedResultIds.size > 0) {
      throw new Error(`Unmatched tool_use IDs left dangling: ${[...expectedResultIds].join(',')}`)
    }
    for (const useId of seenUses) {
      expectedResultIds.add(useId)
    }
  }
  expect(expectedResultIds.size).toBe(0)
}

function createSyntheticEvent(
  seq: number,
  turnId: string,
  type: AgentEventType,
  payload: Readonly<Record<string, unknown>>,
  stepId: string | null = null,
): AgentEventRecord {
  return Object.freeze({
    sessionId: 'sess_boundary',
    seq,
    turnId,
    stepId,
    type,
    surface: EventSurface.APPEND,
    ignorable: 0,
    payload,
    createdAt: FIXED_NOW_MS + seq,
  })
}

async function appendLongDialogueToolStep(params: {
  readonly appender: EventAppender
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly turnIndex: number
  readonly spillStore: SpillStore
}): Promise<void> {
  const toolCallId = `call_${String(params.turnIndex)}`
  const isOversizedSpillTurn = params.turnIndex % SPILL_EVERY_N_TURNS === 0
  const rawOutput = isOversizedSpillTurn
    ? `Log line ${String(params.turnIndex)} 中文数据 `.repeat(OVERSIZED_SPILL_CHUNK_REPEAT)
    : `Tool output payload for turn ${String(params.turnIndex)}: ${'D'.repeat(LARGE_INLINE_TOOL_CHARS)}`
  const captured = await params.spillStore.captureOutput(rawOutput)

  const toolResultPayload: Record<string, unknown> = {
    toolCallId,
    toolName: 'core.read_logs',
    ok: true,
    isError: false,
  }
  if (captured.isSpilled) {
    toolResultPayload.preview = captured.preview
    toolResultPayload.spill = captured.locator
  } else if (!captured.isDegraded) {
    toolResultPayload.content = [{ type: ContentBlockType.TEXT, text: captured.content }]
  }

  await params.appender.appendBatchInSession(params.sessionId, [
    {
      sessionId: params.sessionId,
      turnId: params.turnId,
      stepId: params.stepId,
      type: AgentEventType.TOOL_CALL,
      payload: { toolCallId, toolName: 'core.read_logs', input: { turn: params.turnIndex } },
    },
    {
      sessionId: params.sessionId,
      turnId: params.turnId,
      stepId: params.stepId,
      type: AgentEventType.TOOL_RESULT,
      payload: toolResultPayload,
    },
  ])
}

async function appendLongDialogueTurn(params: {
  readonly appender: EventAppender
  readonly sessionId: string
  readonly turnIndex: number
  readonly spillStore: SpillStore
}): Promise<void> {
  const turnId = `turn_${String(params.turnIndex)}`
  const stepId = `step_${String(params.turnIndex)}`
  await params.appender.append({
    sessionId: params.sessionId,
    turnId,
    stepId: null,
    type: AgentEventType.USER_MESSAGE,
    payload: {
      content: [
        {
          type: ContentBlockType.TEXT,
          text: `Turn ${String(params.turnIndex)}: analyze module state and report progress for ticket #${String(params.turnIndex)}.`,
        },
      ],
    },
  })

  if (params.turnIndex % TOOL_EVERY_N_TURNS === 0) {
    await appendLongDialogueToolStep({ ...params, turnId, stepId })
  }

  await params.appender.append({
    sessionId: params.sessionId,
    turnId,
    stepId,
    type: AgentEventType.ASSISTANT_MESSAGE,
    payload: {
      content: [
        {
          type: ContentBlockType.TEXT,
          text: `Completed turn ${String(params.turnIndex)} verification cleanly.`,
        },
      ],
    },
  })
}

afterEach(async () => {
  while (activeConnections.length > 0) {
    await activeConnections.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dirPath = tempDirs.pop()
    if (!dirPath) continue
    await makeTreeWritable(dirPath)
    await rm(dirPath, { recursive: true, force: true })
  }
})

describe('SpillStore (16 KiB immutable spills, pagination, traversal defense, TTL)', () => {
  it('keeps <= 16 KiB inline and spills > 16 KiB immutably with SHA-256 and compact event payload', async () => {
    const rootDir = await createTempDir('elysia-spill-basic-')
    const store = new SpillStore({ rootDir, now: () => FIXED_NOW_MS })

    const exactLimitText = 'A'.repeat(DEFAULT_SPILL_THRESHOLD_BYTES)
    const inlineResult = await store.captureOutput(exactLimitText)
    expect(inlineResult.isSpilled).toBe(false)
    expect(inlineResult.isDegraded).toBe(false)
    expect(await readdir(rootDir)).toEqual([])

    const oversizedText = 'X'.repeat(SIXTY_FOUR_KIB_CHARS)
    const expectedDigest = createHash('sha256').update(oversizedText, 'utf8').digest('hex')
    const spilled = await store.captureOutput(oversizedText)

    expect(spilled.isSpilled).toBe(true)
    if (!spilled.isSpilled) return
    expect(spilled.byteLength).toBe(SIXTY_FOUR_KIB_CHARS)
    expect(spilled.sha256).toBe(expectedDigest)
    expect(spilled.path).toBe(`2026-12/${spilled.spillId}.txt`)
    expect(spilled.locator).toEqual({
      id: spilled.spillId,
      relPath: spilled.path,
      byteSize: SIXTY_FOUR_KIB_CHARS,
      sha256: expectedDigest,
    })

    const eventPayloadJson = JSON.stringify({
      toolCallId: 'call_big',
      toolName: 'core.web_fetch',
      ok: true,
      preview: spilled.preview,
      spill: spilled.locator,
    })
    expect(Buffer.byteLength(eventPayloadJson, 'utf8')).toBeLessThan(MAX_INLINE_EVENT_PAYLOAD_BYTES)

    // Verify integrity passes and tampering triggers AGENT_SPILL_INTEGRITY_MISMATCH.
    expect(await store.verifyIntegrity({ path: spilled.path }, expectedDigest)).toBe(expectedDigest)
    const diskPath = path.resolve(rootDir, spilled.path)
    await chmod(diskPath, WRITABLE_MODE)
    await writeFile(diskPath, `${oversizedText}!`, 'utf8')
    await expect(
      store.readSlice({ path: spilled.path }, { expectedSha256: expectedDigest }),
    ).rejects.toMatchObject({ code: SpillErrorCode.INTEGRITY_MISMATCH })
  })

  it('paginates multi-byte UTF-8 spill files cleanly by offset without splitting characters', async () => {
    const rootDir = await createTempDir('elysia-spill-utf8-')
    const store = new SpillStore({ rootDir, now: () => FIXED_NOW_MS })
    const originalText = '爱莉希雅内存溢存分页测试-Elysia-🚀-'.repeat(700)
    const written = await store.writeSpill(originalText)

    const collectedChunks: string[] = []
    let nextOffset: number | null = 0
    let pageCount = 0
    while (nextOffset !== null) {
      const page = await store.readSlice(
        { spillId: written.spillId },
        { offsetBytes: nextOffset, maxBytes: SMALL_PAGE_READ_BYTES },
      )
      collectedChunks.push(page.content)
      nextOffset = page.nextOffsetBytes
      pageCount += 1
    }

    expect(pageCount).toBeGreaterThan(10)
    expect(collectedChunks.join('')).toBe(originalText)

    // Verify tiny page sizes (3 bytes on 3-byte CJK, 4 bytes on 4-byte emoji) never corrupt characters.
    const cjkSpill = await store.writeSpill('a爱bc')
    const cjkChunks: string[] = []
    let cjkOffset: number | null = 0
    while (cjkOffset !== null) {
      const page = await store.readSlice(
        { spillId: cjkSpill.spillId },
        { offsetBytes: cjkOffset, maxBytes: 3 },
      )
      cjkChunks.push(page.content)
      cjkOffset = page.nextOffsetBytes
    }
    expect(cjkChunks).toEqual(['a', '爱', 'bc'])

    const emojiSpill = await store.writeSpill('a🚀b')
    const emojiChunks: string[] = []
    let emojiOffset: number | null = 0
    while (emojiOffset !== null) {
      const page = await store.readSlice(
        { spillId: emojiSpill.spillId },
        { offsetBytes: emojiOffset, maxBytes: 4 },
      )
      emojiChunks.push(page.content)
      emojiOffset = page.nextOffsetBytes
    }
    expect(emojiChunks).toEqual(['a', '🚀', 'b'])

    const eofPage = await store.readSlice(
      { path: written.path },
      { offsetBytes: written.byteLength, maxBytes: PAGE_READ_BYTES },
    )
    expect(eofPage.content).toBe('')
    expect(eofPage.hasMore).toBe(false)
    expect(eofPage.nextOffsetBytes).toBeNull()

    await expect(
      store.readSlice({ path: written.path }, { offsetBytes: -1 }),
    ).rejects.toMatchObject({ code: SpillErrorCode.INVALID_RANGE })
    await expect(store.readSlice({ path: written.path }, { maxBytes: 0 })).rejects.toMatchObject({
      code: SpillErrorCode.INVALID_RANGE,
    })
  })

  it('blocks path traversal, invalid spill IDs, symlink escapes, and degrades cleanly on I/O error', async () => {
    const parentDir = await createTempDir('elysia-spill-sec-')
    const rootDir = path.join(parentDir, 'spills')
    await mkdir(rootDir, { recursive: true })
    const outsideSecretPath = path.join(parentDir, 'secret.txt')
    await writeFile(outsideSecretPath, 'TOP_SECRET_CREDENTIAL', 'utf8')

    const store = new SpillStore({ rootDir, now: () => FIXED_NOW_MS })
    const traversalPaths = [
      '../secret.txt',
      '2026-12/../../secret.txt',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      `2026-12\\${FAKE_SYMLINK_UUID}.txt`,
      `2026-12/${FAKE_SYMLINK_UUID}.txt\0.png`,
    ]
    for (const maliciousPath of traversalPaths) {
      await expect(store.readSlice({ path: maliciousPath })).rejects.toMatchObject({
        code: SpillErrorCode.PATH_TRAVERSAL,
      })
    }

    await expect(store.readSlice({ spillId: '../../secret' })).rejects.toMatchObject({
      code: SpillErrorCode.PATH_TRAVERSAL,
    })
    await expect(store.readSlice({ spillId: FAKE_SYMLINK_UUID })).rejects.toMatchObject({
      code: SpillErrorCode.NOT_FOUND,
    })

    // Attempt symlink escape test when host OS grants symlink creation rights.
    const monthDir = path.join(rootDir, '2026-12')
    await mkdir(monthDir, { recursive: true })
    const symlinkTarget = path.join(monthDir, `${FAKE_SYMLINK_UUID}.txt`)
    let isSymlinkCreated = false
    try {
      await symlink(outsideSecretPath, symlinkTarget)
      isSymlinkCreated = true
    } catch {
      isSymlinkCreated = false
    }
    if (isSymlinkCreated) {
      await expect(
        store.readSlice({ path: `2026-12/${FAKE_SYMLINK_UUID}.txt` }),
      ).rejects.toMatchObject({ code: SpillErrorCode.PATH_TRAVERSAL })
    }

    // Disk failure degradation: point SpillStore rootDir at an existing regular file.
    const loggedErrors: string[] = []
    const blockedStore = new SpillStore({
      rootDir: outsideSecretPath,
      logger: {
        warn: () => {},
        error: (_details, message) => {
          loggedErrors.push(message ?? 'error')
        },
      },
      now: () => FIXED_NOW_MS,
    })
    const degraded = await blockedStore.captureOutput('Z'.repeat(SIXTY_FOUR_KIB_CHARS))
    expect(degraded.isSpilled).toBe(false)
    expect(degraded.isDegraded).toBe(true)
    if (degraded.isDegraded) {
      expect(degraded.preview).toContain(SPILL_WRITE_FAILED_MARKER)
    }
    expect(loggedErrors.length).toBe(1)
  })

  it('sweeps expired spills after TTL while protecting active-turn spill IDs', async () => {
    const rootDir = await createTempDir('elysia-spill-ttl-')
    let clockMs = FIXED_NOW_MS
    const store = new SpillStore({
      rootDir,
      ttlMs: DEFAULT_SPILL_TTL_MS,
      now: () => clockMs,
    })

    const expiredSpill = await store.writeSpill('old-1'.repeat(4_000))
    const activeProtectedSpill = await store.writeSpill('active-2'.repeat(4_000))

    clockMs = FIXED_NOW_MS + FIFTEEN_DAYS_MS - ONE_DAY_MS
    const freshSpill = await store.writeSpill('fresh-3'.repeat(4_000))

    const report = await store.cleanupExpired({
      nowMs: FIXED_NOW_MS + FIFTEEN_DAYS_MS,
      activeSpillIds: new Set([activeProtectedSpill.spillId]),
    })

    expect(report.deletedCount).toBe(1)
    expect(report.deletedIds).toEqual([expiredSpill.spillId])
    expect(report.skippedActiveCount).toBe(1)
    expect(report.retainedCount).toBe(1)

    await expect(store.readSlice({ spillId: expiredSpill.spillId })).rejects.toMatchObject({
      code: SpillErrorCode.NOT_FOUND,
    })
    expect(
      (await store.readSlice({ spillId: activeProtectedSpill.spillId })).bytesRead,
    ).toBeGreaterThan(0)
    expect((await store.readSlice({ spillId: freshSpill.spillId })).bytesRead).toBeGreaterThan(0)
  })
})

describe('Three-tier CompactionEngine (microcompact, autoCompact, reactiveCompact + breaker)', () => {
  it('L1 microcompact folds stale oversized tool outputs locally with zero LLM calls and keeps recent turns intact', () => {
    const events: AgentEventRecord[] = [
      createSyntheticEvent(1, 't1', AgentEventType.USER_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Run check 1' }],
      }),
      createSyntheticEvent(2, 't1', AgentEventType.TOOL_CALL, {
        toolCallId: 'c1',
        toolName: 'core.fetch',
        input: {},
      }),
      createSyntheticEvent(3, 't1', AgentEventType.TOOL_RESULT, {
        toolCallId: 'c1',
        toolName: 'core.fetch',
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: 'OLD_DATA_'.repeat(300) }],
      }),
      createSyntheticEvent(4, 't2', AgentEventType.USER_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Run check 2' }],
      }),
      createSyntheticEvent(5, 't2', AgentEventType.TOOL_CALL, {
        toolCallId: 'c2',
        toolName: 'core.fetch',
        input: {},
      }),
      createSyntheticEvent(6, 't2', AgentEventType.TOOL_RESULT, {
        toolCallId: 'c2',
        toolName: 'core.fetch',
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: 'RECENT_DATA_'.repeat(200) }],
      }),
    ]

    const result = microcompactEvents(events, {
      keepRecentTurns: 1,
      inlineCharLimit: MICROCOMPACT_INLINE_LIMIT,
    })

    expect(result.foldedCount).toBe(1)
    expect(result.savedEstimatedTokens).toBeGreaterThan(0)
    assertProjectedToolPairingIntact(result.messages)

    const serialized = JSON.stringify(result.messages)
    expect(serialized).toContain('[Folded historical tool output: core.fetch')
    expect(serialized).toContain('RECENT_DATA_')
    expect(serialized).not.toContain('OLD_DATA_')
  })

  it('never splits paired tool.call / tool.result across replacesThroughSeq (even across interleaved turns)', async () => {
    const events: AgentEventRecord[] = [
      createSyntheticEvent(1, 't1', AgentEventType.USER_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Turn 1' }],
      }),
      createSyntheticEvent(
        2,
        't1',
        AgentEventType.ASSISTANT_MESSAGE,
        {
          content: [{ type: ContentBlockType.TEXT, text: 'Calling tool' }],
        },
        's1',
      ),
      createSyntheticEvent(
        3,
        't1',
        AgentEventType.TOOL_CALL,
        {
          toolCallId: 'call_boundary',
          toolName: 'core.search',
          input: { q: 'test' },
        },
        's1',
      ),
      // Interleaved steer message between tool.call and tool.result with a different turnId.
      createSyntheticEvent(4, 't2', AgentEventType.USER_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Steer while tool runs' }],
      }),
      createSyntheticEvent(
        5,
        't2',
        AgentEventType.TOOL_RESULT,
        {
          toolCallId: 'call_boundary',
          toolName: 'core.search',
          ok: true,
          content: [{ type: ContentBlockType.TEXT, text: 'search results' }],
        },
        's1',
      ),
      createSyntheticEvent(6, 't3', AgentEventType.USER_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Turn 3 question' }],
      }),
      createSyntheticEvent(7, 't3', AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Turn 3 answer' }],
      }),
    ]

    const boundary = findSafeCompactionBoundary(events, { keepTailTurns: 1 })
    expect(boundary).not.toBeNull()
    if (!boundary) return
    expect(boundary.replacesThroughSeq).toBe(5)
    expect(isToolPairingSplitValid(boundary.eventsToCompact, boundary.preservedTailEvents)).toBe(
      true,
    )
    expect(isToolPairingSplitValid(events.slice(0, 3), events.slice(3))).toBe(false)

    // Verify full DB autoCompact keeps raw history rows and falls back cleanly on summarizer error.
    const { appender, sessionId } = await createStoreHarness()
    for (const event of events) {
      await appender.append({
        sessionId,
        turnId: event.turnId,
        stepId: event.stepId,
        type: event.type,
        payload: event.payload,
      })
    }

    const tokenMeter = new TokenMeter()
    const warnings: string[] = []
    let shouldFailSummarize = true
    const engine = new CompactionEngine({
      appender,
      tokenMeter,
      config: {
        autoCompact: { autoCompactRatio: 0.4, keepTailTurns: 1 },
      },
      logger: {
        info: () => {},
        warn: (_details, message) => warnings.push(message ?? 'warn'),
      },
      summarize: async () => {
        if (shouldFailSummarize) throw new Error('summarizer unavailable')
        return 'Summary: completed search call_boundary and handled steer.'
      },
    })

    const fallback = await engine.autoCompact({ sessionId, turnId: 't3', contextWindow: 100 })
    expect(fallback.status).toBe('fallback_microcompact')
    expect(warnings.length).toBe(1)

    shouldFailSummarize = false
    const compacted = await engine.autoCompact({ sessionId, turnId: 't3', contextWindow: 100 })
    expect(compacted.status).toBe('compacted')
    if (compacted.status !== 'compacted') return

    expect(compacted.compactionEvent.surface).toBe(EventSurface.REPLACE)
    expect(compacted.payload.replacesThroughSeq).toBe(5)
    assertProjectedToolPairingIntact(compacted.messages)

    // Original rows 1..7 remain untouched in agent_events (append-only invariant).
    const allPersisted = await appender.loadAllEvents(sessionId)
    expect(allPersisted.slice(0, 7).map((ev) => ev.seq)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(deriveMessages(allPersisted)).toEqual(
      deriveMessages(await appender.loadEventsFromLatestReplace(sessionId)),
    )
  })

  it('L3 reactiveCompact recovers overflow and trips RapidRefillCircuitBreaker on low reclaim or attempt exhaustion', async () => {
    const overflowError = new ElysiaError({
      code: LlmErrorCode.CONTEXT_OVERFLOW,
      domain: ErrorDomain.AGENT,
      message: 'prompt too long',
      httpStatus: HTTP_STATUS_UNPROCESSABLE,
    })
    expect(isContextOverflowError(overflowError)).toBe(true)
    expect(isContextOverflowError(new Error('other'))).toBe(false)

    // Case 1: Insufficient reclaim (< 15%) trips circuit breaker immediately.
    const { appender: lowReclaimAppender, sessionId: lowReclaimSession } =
      await createStoreHarness()
    for (let idx = 1; idx <= 3; idx += 1) {
      await lowReclaimAppender.append({
        sessionId: lowReclaimSession,
        turnId: `t_${String(idx)}`,
        type: AgentEventType.USER_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'S'.repeat(600) }] },
      })
    }

    const lowReclaimBreaker = new RapidRefillCircuitBreaker({
      maxAttemptsPerTurn: 2,
      minReclaimRatio: 0.15,
    })
    let summarizeCalls = 0
    const lowReclaimEngine = new CompactionEngine({
      appender: lowReclaimAppender,
      tokenMeter: new TokenMeter(),
      circuitBreaker: lowReclaimBreaker,
      summarize: async () => {
        summarizeCalls += 1
        return 'BLOATED_SUMMARY_'.repeat(200)
      },
    })

    await expect(
      lowReclaimEngine.reactiveCompact({ sessionId: lowReclaimSession, turnId: 'turn_overflow' }),
    ).rejects.toMatchObject({
      code: AgentErrorCode.CONTEXT_OVERFLOW_UNRECOVERABLE,
      details: { reason: CircuitBreakerTripReason.INSUFFICIENT_RECLAIM_RATIO },
    })
    expect(lowReclaimBreaker.isTripped).toBe(true)
    expect(summarizeCalls).toBe(1)

    // Once tripped, subsequent call refuses immediately with zero summarizer calls.
    await expect(
      lowReclaimEngine.reactiveCompact({ sessionId: lowReclaimSession, turnId: 'turn_overflow' }),
    ).rejects.toMatchObject({ code: AgentErrorCode.CONTEXT_OVERFLOW_UNRECOVERABLE })
    expect(summarizeCalls).toBe(1)

    // Case 2: Max attempts per turn (2) trips on attempt 3 with zero wasted LLM call.
    const { appender: capAppender, sessionId: capSession } = await createStoreHarness()
    for (let idx = 1; idx <= 6; idx += 1) {
      await capAppender.append({
        sessionId: capSession,
        turnId: `t_${String(idx)}`,
        type: AgentEventType.USER_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'M'.repeat(1_200) }] },
      })
    }

    let capSummarizeCalls = 0
    const capBreaker = new RapidRefillCircuitBreaker({
      maxAttemptsPerTurn: 2,
      minReclaimRatio: 0.15,
      maxConsecutiveRapidRefills: 5,
    })
    const capEngine = new CompactionEngine({
      appender: capAppender,
      tokenMeter: new TokenMeter(),
      circuitBreaker: capBreaker,
      summarize: async () => {
        capSummarizeCalls += 1
        return `Compact state #${String(capSummarizeCalls)}`
      },
    })

    const attempt1 = await capEngine.reactiveCompact({ sessionId: capSession, turnId: 'turn_cap' })
    expect(attempt1.attemptNumber).toBe(1)
    expect(attempt1.payload.kind).toBe(CompactionKind.REACTIVE)
    expect(attempt1.reclaimRatio).toBeGreaterThanOrEqual(0.15)

    // Refill context before attempt 2 so attempt 2 also frees >= 15%.
    await capAppender.append({
      sessionId: capSession,
      turnId: 'turn_cap',
      type: AgentEventType.USER_MESSAGE,
      payload: { content: [{ type: ContentBlockType.TEXT, text: 'R'.repeat(2_000) }] },
    })
    const attempt2 = await capEngine.reactiveCompact({ sessionId: capSession, turnId: 'turn_cap' })
    expect(attempt2.attemptNumber).toBe(2)

    await expect(
      capEngine.reactiveCompact({ sessionId: capSession, turnId: 'turn_cap' }),
    ).rejects.toMatchObject({
      code: AgentErrorCode.CONTEXT_OVERFLOW_UNRECOVERABLE,
      details: { reason: CircuitBreakerTripReason.MAX_TURN_ATTEMPTS_EXCEEDED },
    })
    expect(capSummarizeCalls).toBe(2)
  })

  it('maintains bounded steady-state context across a 100-turn conversation with spills and intact tool pairs', async () => {
    const spillRoot = await createTempDir('elysia-100-turn-spills-')
    const spillStore = new SpillStore({ rootDir: spillRoot, now: () => FIXED_NOW_MS })
    const { appender, sessionId } = await createStoreHarness()
    const tokenMeter = new TokenMeter()

    let autoCompactCount = 0
    let reactiveCompactCount = 0
    const engine = new CompactionEngine({
      appender,
      tokenMeter,
      config: {
        microcompact: { enabled: true, keepRecentToolResults: 4, inlineCharLimit: 256 },
        autoCompact: { autoCompactRatio: 0.7, keepTailTurns: 3 },
        reactiveCompact: {
          keepTailTurns: 1,
          maxAttemptsPerTurn: 2,
          minReclaimRatio: 0.15,
          maxConsecutiveRapidRefills: 3,
        },
      },
      summarize: async (request: CompactionSummaryRequest) => {
        const lastSeq = request.eventsToCompact[request.eventsToCompact.length - 1]?.seq ?? 0
        return `State through seq ${String(lastSeq)}: verified ${String(request.eventsToCompact.length)} events.`
      },
    })

    let maxPostStepTokens = 0
    for (let turn = 1; turn <= LONG_DIALOGUE_TURNS; turn += 1) {
      await appendLongDialogueTurn({ appender, sessionId, turnIndex: turn, spillStore })
      const turnId = `turn_${String(turn)}`

      const autoOutcome = await engine.autoCompact({
        sessionId,
        turnId,
        contextWindow: LONG_DIALOGUE_CONTEXT_WINDOW,
      })
      if (autoOutcome.status === 'compacted') {
        autoCompactCount += 1
        assertProjectedToolPairingIntact(autoOutcome.messages)
      }

      if (turn === REACTIVE_TRIGGER_TURN) {
        const reactiveOutcome = await engine.reactiveCompact({
          sessionId,
          turnId,
          stepNumber: turn,
        })
        reactiveCompactCount += 1
        assertProjectedToolPairingIntact(reactiveOutcome.messages)
        engine.circuitBreaker.recordHealthyProgress(turnId)
      }

      const activeSlice = await appender.loadEventsFromLatestReplace(sessionId)
      const projected = engine.microcompact(activeSlice)
      assertProjectedToolPairingIntact(projected.messages)
      maxPostStepTokens = Math.max(maxPostStepTokens, projected.estimatedTokensAfter)
    }

    expect(autoCompactCount).toBeGreaterThanOrEqual(5)
    expect(reactiveCompactCount).toBe(1)
    expect(maxPostStepTokens).toBeLessThan(LONG_DIALOGUE_CONTEXT_WINDOW)

    // Full append-only audit log remains 100% intact with zero deletions and exact monotonic seqs.
    const fullHistory = await appender.loadAllEvents(sessionId)
    expect(fullHistory.length).toBeGreaterThan(LONG_DIALOGUE_TURNS * 2)
    expect(fullHistory.map((ev) => ev.seq)).toEqual(
      Array.from({ length: fullHistory.length }, (_, idx) => idx + 1),
    )

    // Active slice from latest surface='replace' stays compact compared to total history.
    const latestSlice = await appender.loadEventsFromLatestReplace(sessionId)
    expect(latestSlice.length).toBeLessThan(fullHistory.length / 4)
    expect(latestSlice[0]?.surface).toBe(EventSurface.REPLACE)
    expect(deriveMessages(latestSlice)).toEqual(deriveMessages(fullHistory))
  })
})
