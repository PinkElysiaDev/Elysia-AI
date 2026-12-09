#!/usr/bin/env node
/**
 * L4 Chaos Script: Real SIGKILL Hard-Kill & Startup Crash Recovery Verification.
 *
 * 1. Spawns a real Node.js victim subprocess that opens a SQLite WAL database,
 *    writes `status='running'` sessions with dangling `tool.call` events and an
 *    expired `pending` approval ticket, signals readiness over IPC, and holds open;
 * 2. Sends a real OS `SIGKILL` to the victim process (bypassing all shutdown hooks);
 * 3. Spawns a fresh Node.js recovery subprocess that executes `recoverCrashedSessions()`
 *    twice (verifying < 500ms recovery latency, strict idempotency, `TOOL_OUTCOME_UNKNOWN`
 *    projection, expired approval convergence, and healthy follow-up turn writes).
 *
 * Usage:
 *   node tests/chaos/sigkill-recovery.mjs [--sessions 3] [--json]
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AgentEventType,
  ContentBlockType,
  createApprovalBroker,
  createSessionDbHandle,
  deriveMessages,
  EventAppender,
  recoverCrashedSessions,
  SessionErrorCode,
} from '@elysia-ai/agent'
import {
  AgentSessionStatus,
  ApprovalRiskLevel,
  ApprovalStatus,
  createSqliteConnection,
  DbDialect,
  EventSurface,
  MigrationRunner,
} from '@elysia-ai/database'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const CLI_ARG_OFFSET = 2
const DEFAULT_SESSION_COUNT = 3
const RECOVERY_BUDGET_MS = 500
const CHILD_TIMEOUT_MS = 15_000
const KEEP_ALIVE_INTERVAL_MS = 10_000
const EXPIRED_APPROVAL_OFFSET_MS = 60_000
const EXPIRED_APPROVAL_TTL_MS = 1_000
const METRIC_DECIMAL_PLACES = 2
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/
const TEMP_DIR_PREFIX = 'elysia-chaos-sigkill-'
const IPC_VICTIM_ARMED = 'victim:armed'
const JSON_INDENT_SPACES = 2
const EXIT_OK = 0
const EXIT_FAIL = 1

function readFlagValue(argv, index, flagName) {
  const value = argv[index + 1]
  if (value === undefined) {
    throw new Error(`Missing value for ${flagName}`)
  }
  return value
}

function parseSessionCountFlag(raw) {
  if (!POSITIVE_INT_PATTERN.test(raw)) {
    throw new Error(`Invalid --sessions value: "${raw}"`)
  }
  return Number(raw)
}

function parseCliArgs(argv) {
  let mode = 'orchestrator'
  let dbPath = ''
  let sessionCount = DEFAULT_SESSION_COUNT
  let isJsonOutput = false

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    switch (token) {
      case '--victim':
        mode = 'victim'
        break
      case '--recover':
        mode = 'recover'
        break
      case '--db':
        dbPath = readFlagValue(argv, index, token)
        index += 1
        break
      case '--sessions':
        sessionCount = parseSessionCountFlag(readFlagValue(argv, index, token))
        index += 1
        break
      case '--json':
        isJsonOutput = true
        break
      default:
        throw new Error(`Unknown sigkill-recovery option: "${token}"`)
    }
  }
  return { mode, dbPath, sessionCount, isJsonOutput }
}

function buildInterruptedEvents(sessionId, idx) {
  const turnId = `sigkill-turn-${String(idx + 1)}`
  return {
    turnId,
    events: [
      {
        sessionId,
        turnId,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          content: [{ type: ContentBlockType.TEXT, text: `Execute write op #${String(idx + 1)}` }],
        },
      },
      {
        sessionId,
        turnId,
        stepId: `step-${String(idx + 1)}`,
        type: AgentEventType.TOOL_CALL,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          toolCallId: `dangling-call-${String(idx + 1)}`,
          toolName: 'chaos.write_state',
          args: { idx },
        },
      },
    ],
  }
}

async function seedInterruptedSession(appender, approvalBroker, idx) {
  const session = await appender.createSession({
    conversationKey: `chaos:sigkill:group:${String(idx + 1)}`,
    platform: 'chaos',
    botId: 'bot1',
    channelId: `group:${String(idx + 1)}`,
    modelId: 'chaos/model-v1',
  })
  const { turnId, events } = buildInterruptedEvents(session.id, idx)
  await appender.appendBatchInSession(session.id, events, {
    nextSessionStatus: AgentSessionStatus.RUNNING,
  })

  if (idx === 0) {
    await approvalBroker.createApproval({
      sessionId: session.id,
      turnId,
      toolCallId: `expired-approval-call-${String(idx + 1)}`,
      toolName: 'chaos.deploy',
      normalizedArgs: { env: 'prod' },
      riskLevel: ApprovalRiskLevel.HIGH,
      requestedByUserId: null,
      justification: 'Simulated pending approval before SIGKILL',
      timeoutMs: EXPIRED_APPROVAL_TTL_MS,
    })
  }
  return session.id
}

async function runVictimSubprocess(dbPath, sessionCount) {
  const conn = createSqliteConnection({ filename: dbPath })
  const runner = new MigrationRunner({
    db: conn.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: conn.raw,
  })
  await runner.migrateToLatest()

  const dbHandle = createSessionDbHandle(conn.kysely)
  const appender = new EventAppender({ db: dbHandle })
  const expiredOriginNow = Date.now() - EXPIRED_APPROVAL_OFFSET_MS
  const approvalBroker = createApprovalBroker({
    db: dbHandle,
    now: () => expiredOriginNow,
  })
  const sessionIds = []

  for (let idx = 0; idx < sessionCount; idx += 1) {
    sessionIds.push(await seedInterruptedSession(appender, approvalBroker, idx))
  }

  // Keep the database open and signal parent that we are armed for hard SIGKILL.
  process.send?.({ type: IPC_VICTIM_ARMED, pid: process.pid, sessionIds })
  setInterval(() => {}, KEEP_ALIVE_INTERVAL_MS)
}

async function auditRecoveredSessions(appender, recoveredSessions, eventCountsAfterFirst) {
  let secondPassEventDelta = 0
  let isAllSessionsIdle = true
  let isAllFollowUpsSucceeded = true
  let isToolOutcomeUnknownProjected = true

  for (const recovered of recoveredSessions) {
    const eventsAfterSecond = await appender.loadAllEvents(recovered.sessionId)
    secondPassEventDelta +=
      eventsAfterSecond.length - (eventCountsAfterFirst.get(recovered.sessionId) ?? 0)

    const session = await appender.getSession(recovered.sessionId)
    if (session?.status !== AgentSessionStatus.IDLE) {
      isAllSessionsIdle = false
    }

    const projectedJson = JSON.stringify(deriveMessages(eventsAfterSecond))
    if (!projectedJson.includes(SessionErrorCode.TOOL_OUTCOME_UNKNOWN)) {
      isToolOutcomeUnknownProjected = false
    }

    try {
      await appender.append({
        sessionId: recovered.sessionId,
        turnId: `followup-${recovered.sessionId}`,
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          content: [{ type: ContentBlockType.TEXT, text: 'Continue after crash recovery' }],
        },
      })
    } catch {
      isAllFollowUpsSucceeded = false
    }
  }

  return {
    secondPassEventDelta,
    isAllSessionsIdle,
    isAllFollowUpsSucceeded,
    isToolOutcomeUnknownProjected,
  }
}

async function runRecoverySubprocess(dbPath) {
  const conn = createSqliteConnection({ filename: dbPath })
  try {
    const dbHandle = createSessionDbHandle(conn.kysely)
    const appender = new EventAppender({ db: dbHandle })

    const startedAt = performance.now()
    const firstReport = await recoverCrashedSessions({ db: dbHandle, appender })
    const recoveryDurationMs = Number(
      (performance.now() - startedAt).toFixed(METRIC_DECIMAL_PLACES),
    )

    const eventCountsAfterFirst = new Map()
    for (const recovered of firstReport.recoveredSessions) {
      const events = await appender.loadAllEvents(recovered.sessionId)
      eventCountsAfterFirst.set(recovered.sessionId, events.length)
    }

    const secondReport = await recoverCrashedSessions({ db: dbHandle, appender })
    const audit = await auditRecoveredSessions(
      appender,
      firstReport.recoveredSessions,
      eventCountsAfterFirst,
    )
    const expiredRows = await conn.kysely
      .selectFrom('agent_approvals')
      .select(['status'])
      .where('status', '=', ApprovalStatus.EXPIRED)
      .execute()
    await appender.flushAndClose()

    process.stdout.write(
      `${JSON.stringify({
        recoveryDurationMs,
        recoveredSessionCount: firstReport.recoveredSessions.length,
        recoveredToolCallCount: firstReport.recoveredToolCallCount,
        expiredApprovalCount: expiredRows.length,
        secondPassRecoveredSessions: secondReport.recoveredSessions.length,
        secondPassRecoveredToolCalls: secondReport.recoveredToolCallCount,
        ...audit,
      })}\n`,
    )
  } finally {
    await conn.close()
  }
}

function spawnArmedVictimAndSigkill(dbPath, sessionCount) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [SCRIPT_PATH, '--victim', '--db', dbPath, '--sessions', String(sessionCount)],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    )
    const stderrChunks = []
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')))

    let armedPayload = null
    const timeoutId = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Victim subprocess timed out: ${stderrChunks.join('')}`))
    }, CHILD_TIMEOUT_MS)

    child.once('error', (error) => {
      clearTimeout(timeoutId)
      reject(error)
    })

    child.on('message', (message) => {
      if (typeof message === 'object' && message !== null && message.type === IPC_VICTIM_ARMED) {
        armedPayload = message
        child.kill('SIGKILL')
      }
    })

    child.once('exit', (code, signal) => {
      clearTimeout(timeoutId)
      if (armedPayload === null) {
        reject(
          new Error(
            `Victim exited before arming (code=${String(code)}, signal=${String(signal)}): ${stderrChunks.join('')}`,
          ),
        )
        return
      }
      resolve({ victimPid: armedPayload.pid, killCode: code, killSignal: signal })
    })
  })
}

function spawnRecoveryProcessAndReadJson(dbPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, '--recover', '--db', dbPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdoutChunks = []
    const stderrChunks = []
    child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk.toString('utf8')))
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')))

    const timeoutId = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Recovery subprocess timed out: ${stderrChunks.join('')}`))
    }, CHILD_TIMEOUT_MS)

    child.once('error', (error) => {
      clearTimeout(timeoutId)
      reject(error)
    })

    child.once('exit', (code) => {
      clearTimeout(timeoutId)
      if (code !== EXIT_OK) {
        reject(new Error(`Recovery subprocess failed (${String(code)}): ${stderrChunks.join('')}`))
        return
      }
      resolve(JSON.parse(stdoutChunks.join('').trim()))
    })
  })
}

/**
 * Orchestrate the real two-process SIGKILL hard-kill and startup crash recovery test.
 *
 * @param {{ sessionCount?: number }} [options] - Number of running sessions to interrupt.
 * @returns {Promise<Record<string, unknown>>} Structured recovery verification report.
 */
export async function runSigkillRecoveryChaos(options = {}) {
  const sessionCount = options.sessionCount ?? DEFAULT_SESSION_COUNT
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  const dbPath = path.join(tempDir, 'sigkill-recovery.db')

  try {
    const killResult = await spawnArmedVictimAndSigkill(dbPath, sessionCount)
    const recovery = await spawnRecoveryProcessAndReadJson(dbPath)

    const isWithinBudget = recovery.recoveryDurationMs < RECOVERY_BUDGET_MS
    const isIdempotent =
      recovery.secondPassRecoveredSessions === 0 &&
      recovery.secondPassRecoveredToolCalls === 0 &&
      recovery.secondPassEventDelta === 0
    const isPassed =
      isWithinBudget &&
      isIdempotent &&
      recovery.recoveredSessionCount === sessionCount &&
      recovery.recoveredToolCallCount === sessionCount &&
      recovery.expiredApprovalCount >= 1 &&
      recovery.isAllSessionsIdle &&
      recovery.isAllFollowUpsSucceeded &&
      recovery.isToolOutcomeUnknownProjected

    return {
      scenario: 'sigkill-recovery',
      isPassed,
      sessionCount,
      recoveryBudgetMs: RECOVERY_BUDGET_MS,
      ...killResult,
      ...recovery,
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

function isDirectEntry() {
  const entry = process.argv[1]
  return entry !== undefined && path.resolve(entry) === path.resolve(SCRIPT_PATH)
}

if (isDirectEntry()) {
  try {
    const parsed = parseCliArgs(process.argv.slice(CLI_ARG_OFFSET))
    if (parsed.mode === 'victim') {
      await runVictimSubprocess(parsed.dbPath, parsed.sessionCount)
    } else if (parsed.mode === 'recover') {
      await runRecoverySubprocess(parsed.dbPath)
    } else {
      const report = await runSigkillRecoveryChaos({ sessionCount: parsed.sessionCount })
      const output = parsed.isJsonOutput
        ? JSON.stringify(report, null, JSON_INDENT_SPACES)
        : `[sigkill-recovery] passed=${String(report.isPassed)} recovered=${String(report.recoveredSessionCount)}/${String(report.sessionCount)} duration=${String(report.recoveryDurationMs)}ms idempotent=${String(report.secondPassEventDelta === 0)}`
      process.stdout.write(`${output}\n`)
      process.exitCode = report.isPassed ? EXIT_OK : EXIT_FAIL
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = EXIT_FAIL
  }
}
