#!/usr/bin/env node
/**
 * L4 Chaos & Load Script: Multi-Group Concurrent SQLite WAL Burst & Soak.
 *
 * Blasts concurrent message/event bursts across N isolated guild/group sessions against
 * a real file-backed SQLite WAL database while running concurrent snapshot readers,
 * asserting zero uncaught SQLITE_BUSY errors, zero data corruption, strict FIFO
 * sequence ordering per session, bounded RSS/heap growth, and p50/p95/p99 latencies.
 *
 * Usage:
 *   node tests/chaos/burst-soak.mjs [--scale=ci|full] [--guilds=50] [--rate=20] [--json]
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
const SCALE_CI = 'ci'
const SCALE_FULL = 'full'
const SCALE_PRESETS = Object.freeze({
  [SCALE_CI]: Object.freeze({ groupCount: 50, messagesPerGroup: 20, readerProbes: 25 }),
  [SCALE_FULL]: Object.freeze({ groupCount: 50, messagesPerGroup: 100, readerProbes: 100 }),
})
const MAX_ALLOWED_HEAP_DELTA_MIB = 128
const DEFAULT_MEASURED_WAVES = 3
const DEFAULT_MAX_P99_MS = 50
const DEFAULT_MAX_RSS_DELTA_PCT = 50
const DEFAULT_MAX_RSS_SLOPE_MIB_PER_WAVE = 24
const DEFAULT_MAX_RSS_ABSOLUTE_MIB = 512
const MAX_WARMUP_GROUPS = 100
const BYTES_PER_MIB = 1024 * 1024
const PERCENT_MULTIPLIER = 100
const METRIC_DECIMAL_PLACES = 2
const PERCENTILE_P50 = 0.5
const PERCENTILE_P95 = 0.95
const PERCENTILE_P99 = 0.99
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/
const SQLITE_INTEGRITY_OK = 'ok'
const TEMP_DIR_PREFIX = 'elysia-chaos-burst-'
const JSON_INDENT_SPACES = 2
const EXIT_OK = 0
const EXIT_FAIL = 1

function roundMetric(value) {
  return Number(value.toFixed(METRIC_DECIMAL_PLACES))
}

function splitCliToken(argv, index) {
  const token = argv[index]
  const eqIndex = token.indexOf('=')
  if (eqIndex >= 0) {
    return {
      flag: token.slice(0, eqIndex),
      inlineValue: token.slice(eqIndex + 1),
    }
  }
  return { flag: token, inlineValue: undefined }
}

function consumeFlagValue(argv, index, flagName, inlineValue) {
  if (inlineValue !== undefined) {
    return { rawValue: inlineValue, consumedExtra: 0 }
  }
  const nextValue = argv[index + 1]
  if (nextValue === undefined) {
    throw new Error(`Missing value for ${flagName}`)
  }
  return { rawValue: nextValue, consumedExtra: 1 }
}

function parsePositiveIntValue(rawValue, flagName) {
  if (!POSITIVE_INT_PATTERN.test(rawValue)) {
    throw new Error(`Invalid value for ${flagName}: "${String(rawValue ?? '')}"`)
  }
  return Number(rawValue)
}

function parseScaleValue(rawValue) {
  if (rawValue === SCALE_CI || rawValue === SCALE_FULL) {
    return rawValue
  }
  throw new Error(
    `Invalid value for --scale: "${rawValue}" (expected "${SCALE_CI}" or "${SCALE_FULL}")`,
  )
}

function parseBurstArgs(argv) {
  let scale = SCALE_CI
  let groupCount
  let messagesPerGroup
  let readerProbes
  let waves = DEFAULT_MEASURED_WAVES
  let maxP99Ms = DEFAULT_MAX_P99_MS
  let maxRssDeltaPct = DEFAULT_MAX_RSS_DELTA_PCT
  let maxRssSlopeMiBPerWave = DEFAULT_MAX_RSS_SLOPE_MIB_PER_WAVE
  let maxRssAbsoluteMiB = DEFAULT_MAX_RSS_ABSOLUTE_MIB
  let isJsonOutput = false

  for (let index = 0; index < argv.length; index += 1) {
    const { flag, inlineValue } = splitCliToken(argv, index)
    if (flag === '--json') {
      isJsonOutput = true
      continue
    }
    const { rawValue, consumedExtra } = consumeFlagValue(argv, index, flag, inlineValue)
    index += consumedExtra
    if (flag === '--scale') {
      scale = parseScaleValue(rawValue)
    } else if (flag === '--groups' || flag === '--guilds') {
      groupCount = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--messages-per-group' || flag === '--rate') {
      messagesPerGroup = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--reader-probes') {
      readerProbes = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--waves') {
      waves = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--max-p99-ms') {
      maxP99Ms = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--max-rss-delta-pct') {
      maxRssDeltaPct = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--max-rss-slope-mib') {
      maxRssSlopeMiBPerWave = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--max-rss-mib') {
      maxRssAbsoluteMiB = parsePositiveIntValue(rawValue, flag)
    } else {
      throw new Error(`Unknown burst-soak option: "${flag}"`)
    }
  }

  const preset = SCALE_PRESETS[scale]
  return {
    scale,
    groupCount: groupCount ?? preset.groupCount,
    messagesPerGroup: messagesPerGroup ?? preset.messagesPerGroup,
    readerProbes: readerProbes ?? preset.readerProbes,
    waves,
    maxP99Ms,
    maxRssDeltaPct,
    maxRssSlopeMiBPerWave,
    maxRssAbsoluteMiB,
    isJsonOutput,
  }
}

function isSqliteBusyError(error) {
  const code =
    typeof error === 'object' && error !== null ? String(Reflect.get(error, 'code') ?? '') : ''
  const message = error instanceof Error ? error.message : String(error)
  return code.includes('SQLITE_BUSY') || message.includes('SQLITE_BUSY')
}

function computeLatencyPercentiles(latenciesMs) {
  if (latenciesMs.length === 0) {
    return { p50Ms: 0, p95Ms: 0, p99Ms: 0 }
  }
  const sorted = [...latenciesMs].sort((left, right) => left - right)
  const pick = (ratio) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
    return roundMetric(sorted[idx])
  }
  return {
    p50Ms: pick(PERCENTILE_P50),
    p95Ms: pick(PERCENTILE_P95),
    p99Ms: pick(PERCENTILE_P99),
  }
}

async function createGroupSessions(appender, groupCount, keyPrefix = 'chaos:bot1:group') {
  const sessionIds = []
  for (let groupIdx = 0; groupIdx < groupCount; groupIdx += 1) {
    const session = await appender.createSession({
      conversationKey: `${keyPrefix}:${String(groupIdx + 1)}`,
      platform: 'chaos',
      botId: 'bot1',
      channelId: `${keyPrefix}:${String(groupIdx + 1)}`,
      modelId: 'mock/chaos-v1',
    })
    sessionIds.push(session.id)
  }
  return sessionIds
}

async function runGroupWriteBurst(
  appender,
  sessionId,
  groupIndex,
  messagesPerGroup,
  counters,
  latenciesMs,
) {
  for (let msgIdx = 0; msgIdx < messagesPerGroup; msgIdx += 1) {
    const startedAt = performance.now()
    try {
      await appender.append({
        sessionId,
        turnId: `g${String(groupIndex)}-t${String(msgIdx)}`,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        payload: { groupIndex, messageIndex: msgIdx, text: `burst-${String(msgIdx)}` },
      })
      latenciesMs.push(performance.now() - startedAt)
    } catch (error) {
      if (isSqliteBusyError(error)) {
        counters.sqliteBusyErrors += 1
      } else {
        counters.unexpectedErrors += 1
      }
    }
  }
}

async function runConcurrentWalReaders(readerConn, sessionIds, readerProbes, counters) {
  const countStmt = readerConn.raw.prepare(
    'SELECT COUNT(*) AS cnt FROM agent_events WHERE session_id = ?',
  )
  for (let probe = 0; probe < readerProbes; probe += 1) {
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

function computeLinearSlope(samples) {
  const n = samples.length
  if (n < 2) return 0
  let sumX = 0
  let sumY = 0
  let sumXY = 0
  let sumXX = 0
  for (let i = 0; i < n; i += 1) {
    const y = samples[i]
    sumX += i
    sumY += y
    sumXY += i * y
    sumXX += i * i
  }
  const denom = n * sumXX - sumX * sumX
  return denom === 0 ? 0 : roundMetric((n * sumXY - sumX * sumY) / denom)
}

function measureMemoryMetrics(baselineUsage, finalUsage, waveRssMiB) {
  const heapDeltaMiB = roundMetric((finalUsage.heapUsed - baselineUsage.heapUsed) / BYTES_PER_MIB)
  const rssBaselineMiB = roundMetric(baselineUsage.rss / BYTES_PER_MIB)
  const rssFinalMiB = roundMetric(finalUsage.rss / BYTES_PER_MIB)
  const rssDeltaPct = roundMetric(
    ((finalUsage.rss - baselineUsage.rss) / Math.max(1, baselineUsage.rss)) * PERCENT_MULTIPLIER,
  )
  const rssPeakMiB = roundMetric(Math.max(rssBaselineMiB, rssFinalMiB, ...waveRssMiB))
  const rssSlopeMiBPerWave = computeLinearSlope(waveRssMiB)
  return {
    heapDeltaMiB,
    rssBaselineMiB,
    rssFinalMiB,
    rssDeltaPct,
    waveRssMiB,
    rssPeakMiB,
    rssSlopeMiBPerWave,
  }
}

function buildBurstSoakReport(params) {
  const expectedTotalEvents = params.groupCount * params.messagesPerGroup * params.waves
  const isLatencyWithinBudget = params.percentiles.p99Ms < params.maxP99Ms
  const isRssWithinBudget =
    params.memory.rssDeltaPct <= params.maxRssDeltaPct &&
    params.memory.rssSlopeMiBPerWave <= params.maxRssSlopeMiBPerWave &&
    params.memory.rssPeakMiB <= params.maxRssAbsoluteMiB
  const isMemoryStable =
    params.memory.heapDeltaMiB < MAX_ALLOWED_HEAP_DELTA_MIB && isRssWithinBudget
  const warmupErrors =
    params.warmupCounters.sqliteBusyErrors + params.warmupCounters.unexpectedErrors
  const isPassed =
    warmupErrors === 0 &&
    params.counters.sqliteBusyErrors === 0 &&
    params.counters.unexpectedErrors === 0 &&
    params.verification.verifiedEvents === expectedTotalEvents &&
    params.verification.isFifoOrderIntact &&
    params.verification.isIntegrityOk &&
    isLatencyWithinBudget &&
    isMemoryStable

  return {
    scenario: 'burst-soak',
    scale: params.scale,
    isPassed,
    waves: params.waves,
    groupCount: params.groupCount,
    guildCount: params.groupCount,
    messagesPerGroup: params.messagesPerGroup,
    ratePerGuild: params.messagesPerGroup,
    expectedTotalEvents,
    verifiedEvents: params.verification.verifiedEvents,
    readerProbesCompleted: params.counters.readerProbesCompleted,
    warmupSqliteBusyErrors: params.warmupCounters.sqliteBusyErrors,
    warmupUnexpectedErrors: params.warmupCounters.unexpectedErrors,
    sqliteBusyErrors: params.counters.sqliteBusyErrors,
    unexpectedErrors: params.counters.unexpectedErrors,
    isFifoOrderIntact: params.verification.isFifoOrderIntact,
    isIntegrityOk: params.verification.isIntegrityOk,
    p50Ms: params.percentiles.p50Ms,
    p95Ms: params.percentiles.p95Ms,
    p99Ms: params.percentiles.p99Ms,
    maxP99Ms: params.maxP99Ms,
    isLatencyWithinBudget,
    heapDeltaMb: params.memory.heapDeltaMiB,
    heapDeltaMiB: params.memory.heapDeltaMiB,
    rssBaselineMiB: params.memory.rssBaselineMiB,
    rssFinalMiB: params.memory.rssFinalMiB,
    rssPeakMiB: params.memory.rssPeakMiB,
    waveRssMiB: params.memory.waveRssMiB,
    rssSlopeMiBPerWave: params.memory.rssSlopeMiBPerWave,
    maxRssSlopeMiBPerWave: params.maxRssSlopeMiBPerWave,
    maxRssAbsoluteMiB: params.maxRssAbsoluteMiB,
    rssDeltaPct: params.memory.rssDeltaPct,
    maxRssDeltaPct: params.maxRssDeltaPct,
    isRssWithinBudget,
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

async function executeBurstWorkload(appender, readerConn, sessionIds, params) {
  const counters = { sqliteBusyErrors: 0, unexpectedErrors: 0, readerProbesCompleted: 0 }
  const latenciesMs = []
  const startedAt = performance.now()
  const writerTasks = sessionIds.map((sessionId, groupIdx) =>
    runGroupWriteBurst(
      appender,
      sessionId,
      groupIdx,
      params.messagesPerGroup,
      counters,
      latenciesMs,
    ),
  )
  await Promise.all([
    ...writerTasks,
    runConcurrentWalReaders(readerConn, sessionIds, params.readerProbes, counters),
  ])
  return { counters, latenciesMs, durationMs: Math.round(performance.now() - startedAt) }
}

/**
 * Execute the multi-group SQLite WAL concurrent burst & soak scenario.
 *
 * @param {{ scale?: 'ci' | 'full'; groupCount?: number; messagesPerGroup?: number; readerProbes?: number }} [options] - Workload scale.
 * @returns {Promise<Record<string, unknown>>} Structured chaos verification metrics.
 */
export async function runBurstSoakChaos(options = {}) {
  const scale = options.scale ?? SCALE_CI
  const preset = SCALE_PRESETS[scale] ?? SCALE_PRESETS[SCALE_CI]
  const groupCount = options.groupCount ?? preset.groupCount
  const messagesPerGroup = options.messagesPerGroup ?? preset.messagesPerGroup
  const readerProbes = options.readerProbes ?? preset.readerProbes
  const waves = options.waves ?? DEFAULT_MEASURED_WAVES
  const maxP99Ms = options.maxP99Ms ?? DEFAULT_MAX_P99_MS
  const maxRssDeltaPct = options.maxRssDeltaPct ?? DEFAULT_MAX_RSS_DELTA_PCT
  const maxRssSlopeMiBPerWave =
    options.maxRssSlopeMiBPerWave ?? DEFAULT_MAX_RSS_SLOPE_MIB_PER_WAVE
  const maxRssAbsoluteMiB = options.maxRssAbsoluteMiB ?? DEFAULT_MAX_RSS_ABSOLUTE_MIB
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  const { writerConn, readerConn } = await openMigratedBurstDatabase(
    path.join(tempDir, 'burst-soak.db'),
  )

  try {
    const appender = new EventAppender({ db: createSessionDbHandle(writerConn.kysely) })
    // Wave 0 (steady-state warmup): warms V8 JIT, Kysely query builders, and SQLite WAL page cache.
    // Zero warmup errors are enforced just like measured waves (R6-N12).
    const warmupGroups = Math.min(groupCount, MAX_WARMUP_GROUPS)
    const warmupSessionIds = await createGroupSessions(appender, warmupGroups, 'chaos:bot1:warmup')
    const warmupWorkload = await executeBurstWorkload(appender, readerConn, warmupSessionIds, {
      messagesPerGroup,
      readerProbes: Math.min(readerProbes, warmupGroups),
    })
    writerConn.raw.pragma('wal_checkpoint(TRUNCATE)')

    const baselineUsage = process.memoryUsage()
    const totalCounters = { sqliteBusyErrors: 0, unexpectedErrors: 0, readerProbesCompleted: 0 }
    const allLatenciesMs = []
    const allWaveSessionIds = []
    const waveRssMiB = []
    let totalDurationMs = 0

    for (let waveIndex = 0; waveIndex < waves; waveIndex += 1) {
      const waveSessionIds = await createGroupSessions(
        appender,
        groupCount,
        `chaos:bot1:wave${String(waveIndex + 1)}`,
      )
      allWaveSessionIds.push(...waveSessionIds)
      const waveWorkload = await executeBurstWorkload(appender, readerConn, waveSessionIds, {
        messagesPerGroup,
        readerProbes,
      })
      totalCounters.sqliteBusyErrors += waveWorkload.counters.sqliteBusyErrors
      totalCounters.unexpectedErrors += waveWorkload.counters.unexpectedErrors
      totalCounters.readerProbesCompleted += waveWorkload.counters.readerProbesCompleted
      allLatenciesMs.push(...waveWorkload.latenciesMs)
      totalDurationMs += waveWorkload.durationMs
      writerConn.raw.pragma('wal_checkpoint(TRUNCATE)')
      waveRssMiB.push(roundMetric(process.memoryUsage().rss / BYTES_PER_MIB))
    }

    // Sample final memory BEFORE verifySessionIntegrity so loadAllEvents buffers do not skew RSS.
    const finalUsage = process.memoryUsage()
    const memory = measureMemoryMetrics(baselineUsage, finalUsage, waveRssMiB)
    const verification = await verifySessionIntegrity(
      appender,
      writerConn,
      allWaveSessionIds,
      messagesPerGroup,
    )
    await appender.flushAndClose()
    writerConn.raw.pragma('wal_checkpoint(TRUNCATE)')
    const percentiles = computeLatencyPercentiles(allLatenciesMs)
    return buildBurstSoakReport({
      scale,
      waves,
      groupCount,
      messagesPerGroup,
      maxP99Ms,
      maxRssDeltaPct,
      maxRssSlopeMiBPerWave,
      maxRssAbsoluteMiB,
      warmupCounters: warmupWorkload.counters,
      counters: totalCounters,
      verification,
      memory,
      percentiles,
      durationMs: totalDurationMs,
    })
  } finally {
    await readerConn.close()
    await writerConn.close()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

function formatBurstSummaryLine(report) {
  return `[burst-soak] scale=${String(report.scale)} waves=${String(report.waves)} passed=${String(report.isPassed)} events=${String(report.verifiedEvents)}/${String(report.expectedTotalEvents)} p50=${String(report.p50Ms)}ms p95=${String(report.p95Ms)}ms p99=${String(report.p99Ms)}ms busyErrors=${String(report.sqliteBusyErrors)} rssDelta=${String(report.rssDeltaPct)}% rssSlope=${String(report.rssSlopeMiBPerWave)}MiB/wave rssPeak=${String(report.rssPeakMiB)}MiB heapDelta=${String(report.heapDeltaMiB)}MiB duration=${String(report.durationMs)}ms`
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
      : formatBurstSummaryLine(report)
    process.stdout.write(`${output}\n`)
    process.exitCode = report.isPassed ? EXIT_OK : EXIT_FAIL
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = EXIT_FAIL
  }
}
