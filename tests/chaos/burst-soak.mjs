#!/usr/bin/env node
/**
 * L4 Chaos & Load Script: Multi-Group Concurrent SQLite WAL Burst & Soak.
 *
 * Blasts concurrent message/event bursts across N isolated group sessions against
 * a real file-backed SQLite WAL database while running concurrent snapshot readers,
 * asserting zero uncaught SQLITE_BUSY errors, zero data corruption, strict FIFO
 * sequence ordering per session, and bounded memory growth.
 *
 * Usage:
 *   node tests/chaos/burst-soak.mjs [--groups 50] [--messages-per-group 20] [--json]
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentEventType, createSessionDbHandle, EventAppender } from '@elysia-ai/agent'
import {
  createSqliteConnection,
  DbDialect,
  EventSurface,
  MigrationRunner,
} from '@elysia-ai/database'

const CLI_ARG_OFFSET = 2
const DEFAULT_GROUP_COUNT = 50
const DEFAULT_MESSAGES_PER_GROUP = 20
const DEFAULT_READER_PROBES = 25
const MAX_ALLOWED_HEAP_DELTA_MIB = 128
const BYTES_PER_MIB = 1024 * 1024
const METRIC_DECIMAL_PLACES = 2
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/
const SQLITE_INTEGRITY_OK = 'ok'
const TEMP_DIR_PREFIX = 'elysia-chaos-burst-'
const JSON_INDENT_SPACES = 2
const EXIT_OK = 0
const EXIT_FAIL = 1

function readPositiveIntFlag(argv, index, flagName) {
  const rawValue = argv[index + 1]
  if (rawValue === undefined || !POSITIVE_INT_PATTERN.test(rawValue)) {
    throw new Error(`Invalid value for ${flagName}: "${String(rawValue ?? '')}"`)
  }
  return Number(rawValue)
}

function parseBurstArgs(argv) {
  let groupCount = DEFAULT_GROUP_COUNT
  let messagesPerGroup = DEFAULT_MESSAGES_PER_GROUP
  let isJsonOutput = false

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    switch (token) {
      case '--groups':
        groupCount = readPositiveIntFlag(argv, index, token)
        index += 1
        break
      case '--messages-per-group':
        messagesPerGroup = readPositiveIntFlag(argv, index, token)
        index += 1
        break
      case '--json':
        isJsonOutput = true
        break
      default:
        throw new Error(`Unknown burst-soak option: "${token}"`)
    }
  }
  return { groupCount, messagesPerGroup, isJsonOutput }
}

function isSqliteBusyError(error) {
  const code =
    typeof error === 'object' && error !== null ? String(Reflect.get(error, 'code') ?? '') : ''
  const message = error instanceof Error ? error.message : String(error)
  return code.includes('SQLITE_BUSY') || message.includes('SQLITE_BUSY')
}

async function createGroupSessions(appender, groupCount) {
  const sessionIds = []
  for (let groupIdx = 0; groupIdx < groupCount; groupIdx += 1) {
    const session = await appender.createSession({
      conversationKey: `chaos:bot1:group:${String(groupIdx + 1)}`,
      platform: 'chaos',
      botId: 'bot1',
      channelId: `group:${String(groupIdx + 1)}`,
      modelId: 'mock/chaos-v1',
    })
    sessionIds.push(session.id)
  }
  return sessionIds
}

async function runGroupWriteBurst(appender, sessionId, groupIndex, messagesPerGroup, counters) {
  for (let msgIdx = 0; msgIdx < messagesPerGroup; msgIdx += 1) {
    try {
      await appender.append({
        sessionId,
        turnId: `g${String(groupIndex)}-t${String(msgIdx)}`,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: { groupIndex, messageIndex: msgIdx, text: `burst-${String(msgIdx)}` },
      })
    } catch (error) {
      if (isSqliteBusyError(error)) {
        counters.sqliteBusyErrors += 1
      } else {
        counters.unexpectedErrors += 1
      }
    }
  }
}

async function runConcurrentWalReaders(readerConn, sessionIds, counters) {
  const countStmt = readerConn.raw.prepare(
    'SELECT COUNT(*) AS cnt FROM agent_events WHERE session_id = ?',
  )
  for (let probe = 0; probe < DEFAULT_READER_PROBES; probe += 1) {
    const targetSessionId = sessionIds[probe % sessionIds.length]
    try {
      countStmt.get(targetSessionId)
      counters.readerProbesCompleted += 1
    } catch (error) {
      if (isSqliteBusyError(error)) {
        counters.sqliteBusyErrors += 1
      } else {
        counters.unexpectedErrors += 1
      }
    }
    await new Promise((resolve) => setImmediate(resolve))
  }
}

async function verifySessionIntegrity(appender, conn, sessionIds, messagesPerGroup) {
  let verifiedEvents = 0
  let isFifoOrderIntact = true

  for (const sessionId of sessionIds) {
    const events = await appender.loadAllEvents(sessionId)
    if (events.length !== messagesPerGroup) {
      isFifoOrderIntact = false
      continue
    }
    for (let idx = 0; idx < events.length; idx += 1) {
      const event = events[idx]
      if (event.seq !== idx + 1 || event.payload.messageIndex !== idx) {
        isFifoOrderIntact = false
      }
    }
    verifiedEvents += events.length
  }

  const integrityRow = conn.raw.prepare('PRAGMA integrity_check').get()
  const isIntegrityOk = integrityRow?.integrity_check === SQLITE_INTEGRITY_OK
  return { verifiedEvents, isFifoOrderIntact, isIntegrityOk }
}

function buildBurstSoakReport(params) {
  const expectedTotalEvents = params.groupCount * params.messagesPerGroup
  const isMemoryStable = params.heapDeltaMb < MAX_ALLOWED_HEAP_DELTA_MIB
  const isPassed =
    params.counters.sqliteBusyErrors === 0 &&
    params.counters.unexpectedErrors === 0 &&
    params.verification.verifiedEvents === expectedTotalEvents &&
    params.verification.isFifoOrderIntact &&
    params.verification.isIntegrityOk &&
    isMemoryStable

  return {
    scenario: 'burst-soak',
    isPassed,
    groupCount: params.groupCount,
    messagesPerGroup: params.messagesPerGroup,
    expectedTotalEvents,
    verifiedEvents: params.verification.verifiedEvents,
    readerProbesCompleted: params.counters.readerProbesCompleted,
    sqliteBusyErrors: params.counters.sqliteBusyErrors,
    unexpectedErrors: params.counters.unexpectedErrors,
    isFifoOrderIntact: params.verification.isFifoOrderIntact,
    isIntegrityOk: params.verification.isIntegrityOk,
    heapDeltaMb: params.heapDeltaMb,
    isMemoryStable,
    durationMs: params.durationMs,
  }
}

async function openMigratedBurstDatabase(dbPath) {
  const writerConn = createSqliteConnection({ filename: dbPath })
  const runner = new MigrationRunner({
    db: writerConn.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: writerConn.raw,
  })
  await runner.migrateToLatest()
  const readerConn = createSqliteConnection({ filename: dbPath, isReadonly: true })
  return { writerConn, readerConn }
}

/**
 * Execute the multi-group SQLite WAL concurrent burst & soak scenario.
 *
 * @param {{ groupCount?: number; messagesPerGroup?: number }} [options] - Workload scale.
 * @returns {Promise<Record<string, unknown>>} Structured chaos verification metrics.
 */
export async function runBurstSoakChaos(options = {}) {
  const groupCount = options.groupCount ?? DEFAULT_GROUP_COUNT
  const messagesPerGroup = options.messagesPerGroup ?? DEFAULT_MESSAGES_PER_GROUP
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  const { writerConn, readerConn } = await openMigratedBurstDatabase(
    path.join(tempDir, 'burst-soak.db'),
  )

  try {
    const appender = new EventAppender({ db: createSessionDbHandle(writerConn.kysely) })
    const sessionIds = await createGroupSessions(appender, groupCount)
    const baselineHeapBytes = process.memoryUsage().heapUsed
    const startedAt = performance.now()
    const counters = { sqliteBusyErrors: 0, unexpectedErrors: 0, readerProbesCompleted: 0 }

    const writerTasks = sessionIds.map((sessionId, groupIdx) =>
      runGroupWriteBurst(appender, sessionId, groupIdx, messagesPerGroup, counters),
    )
    await Promise.all([...writerTasks, runConcurrentWalReaders(readerConn, sessionIds, counters)])

    const durationMs = Math.round(performance.now() - startedAt)
    const verification = await verifySessionIntegrity(
      appender,
      writerConn,
      sessionIds,
      messagesPerGroup,
    )
    await appender.flushAndClose()
    const heapDeltaMb = Number(
      ((process.memoryUsage().heapUsed - baselineHeapBytes) / BYTES_PER_MIB).toFixed(
        METRIC_DECIMAL_PLACES,
      ),
    )
    return buildBurstSoakReport({
      groupCount,
      messagesPerGroup,
      counters,
      verification,
      heapDeltaMb,
      durationMs,
    })
  } finally {
    await readerConn.close()
    await writerConn.close()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

function isDirectEntry() {
  const entry = process.argv[1]
  return entry !== undefined && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url))
}

if (isDirectEntry()) {
  try {
    const parsed = parseBurstArgs(process.argv.slice(CLI_ARG_OFFSET))
    const report = await runBurstSoakChaos(parsed)
    const output = parsed.isJsonOutput
      ? JSON.stringify(report, null, JSON_INDENT_SPACES)
      : `[burst-soak] passed=${String(report.isPassed)} events=${String(report.verifiedEvents)}/${String(report.expectedTotalEvents)} busyErrors=${String(report.sqliteBusyErrors)} duration=${String(report.durationMs)}ms heapDelta=${String(report.heapDeltaMb)}MiB`
    process.stdout.write(`${output}\n`)
    process.exitCode = report.isPassed ? EXIT_OK : EXIT_FAIL
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = EXIT_FAIL
  }
}
