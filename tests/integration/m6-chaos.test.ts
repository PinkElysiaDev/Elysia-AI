import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const CHAOS_DIR = path.resolve(TEST_DIR, '../chaos')
const BURST_SOAK_SCRIPT = path.join(CHAOS_DIR, 'burst-soak.mjs')
const ABORT_STORM_SCRIPT = path.join(CHAOS_DIR, 'abort-storm.mjs')
const SIGKILL_RECOVERY_SCRIPT = path.join(CHAOS_DIR, 'sigkill-recovery.mjs')

const SUBPROCESS_TIMEOUT_MS = 20_000
const BURST_GROUP_COUNT = 25
const BURST_MESSAGES_PER_GROUP = 20
// Allow realistic scheduling/RSS headroom when running concurrently under Vitest + V8 coverage
// on shared 2-vCPU CI runners (standalone `chaos-smoke` CI job enforces strict 50ms / 50% defaults).
const BURST_VITEST_MAX_P99_MS = 250
const BURST_VITEST_MAX_RSS_DELTA_PCT = 150
const ABORT_STORM_TURN_COUNT = 16
const ABORT_STORM_MIN_MS = 10
const ABORT_STORM_MAX_MS = 80
const ABORT_STORM_SEED = 20_261_208
const ABORT_CONVERGENCE_BUDGET_MS = 1_000
const SIGKILL_SESSION_COUNT = 3
const SIGKILL_RECOVERY_BUDGET_MS = 500

interface BurstSoakReport {
  readonly scenario: string
  readonly scale: string
  readonly isPassed: boolean
  readonly waves: number
  readonly expectedTotalEvents: number
  readonly verifiedEvents: number
  readonly readerProbesCompleted: number
  readonly warmupSqliteBusyErrors: number
  readonly warmupUnexpectedErrors: number
  readonly sqliteBusyErrors: number
  readonly unexpectedErrors: number
  readonly isFifoOrderIntact: boolean
  readonly isIntegrityOk: boolean
  readonly p50Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
  readonly isLatencyWithinBudget: boolean
  readonly rssDeltaPct: number
  readonly waveRssMiB: readonly number[]
  readonly rssSlopeMiBPerWave: number
  readonly rssPeakMiB: number
  readonly isRssWithinBudget: boolean
  readonly heapDeltaMiB: number
  readonly isMemoryStable: boolean
}

interface AbortStormReport {
  readonly scenario: string
  readonly scale: string
  readonly isPassed: boolean
  readonly turnCount: number
  readonly concurrency: number
  readonly maxConvergenceMs: number
  readonly totalToolCalls: number
  readonly orphanToolCallCount: number
  readonly orphanToolCalls: number
  readonly stuckRunningSessionCount: number
  readonly leakedHandleCount: number
  readonly leakedHandles: number
  readonly hotUnloadInjectedCount: number
}

interface SigkillRecoveryReport {
  readonly scenario: string
  readonly scale: string
  readonly isPassed: boolean
  readonly sessionCount: number
  readonly killSignal: string | null
  readonly recoveryDurationMs: number
  readonly recoveredSessionCount: number
  readonly recoveredToolCallCount: number
  readonly expiredApprovalCount: number
  readonly secondPassRecoveredSessions: number
  readonly secondPassRecoveredToolCalls: number
  readonly secondPassEventDelta: number
  readonly idempotentDelta: number
  readonly isIdempotent: boolean
  readonly isAllSessionsIdle: boolean
  readonly isAllFollowUpsSucceeded: boolean
  readonly isToolOutcomeUnknownProjected: boolean
}

async function runChaosScriptJson<TReport>(
  scriptPath: string,
  args: readonly string[],
): Promise<TReport> {
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, ...args, '--json'], {
    timeout: SUBPROCESS_TIMEOUT_MS,
    encoding: 'utf8',
  })
  return JSON.parse(stdout.trim()) as TReport
}

describe('M6 L4 Chaos & Load Verification Suite', () => {
  it('passes SQLite WAL multi-group burst-soak with zero SQLITE_BUSY, intact FIFO, and zero corruption', async () => {
    const report = await runChaosScriptJson<BurstSoakReport>(BURST_SOAK_SCRIPT, [
      '--groups',
      String(BURST_GROUP_COUNT),
      '--messages-per-group',
      String(BURST_MESSAGES_PER_GROUP),
      '--max-p99-ms',
      String(BURST_VITEST_MAX_P99_MS),
      '--max-rss-delta-pct',
      String(BURST_VITEST_MAX_RSS_DELTA_PCT),
    ])

    expect(report.scenario).toBe('burst-soak')
    expect(report.scale).toBe('ci')
    expect(report.waves).toBe(3)
    expect(report.isPassed).toBe(true)
    expect(report.warmupSqliteBusyErrors).toBe(0)
    expect(report.warmupUnexpectedErrors).toBe(0)
    expect(report.sqliteBusyErrors).toBe(0)
    expect(report.unexpectedErrors).toBe(0)
    expect(report.verifiedEvents).toBe(BURST_GROUP_COUNT * BURST_MESSAGES_PER_GROUP * 3)
    expect(report.readerProbesCompleted).toBeGreaterThan(0)
    expect(report.isFifoOrderIntact).toBe(true)
    expect(report.isIntegrityOk).toBe(true)
    expect(report.p50Ms).toBeGreaterThanOrEqual(0)
    expect(report.p95Ms).toBeGreaterThanOrEqual(report.p50Ms)
    expect(report.p99Ms).toBeGreaterThanOrEqual(report.p95Ms)
    expect(report.isLatencyWithinBudget).toBe(true)
    expect(Number.isFinite(report.rssDeltaPct)).toBe(true)
    expect(report.waveRssMiB).toHaveLength(3)
    expect(Number.isFinite(report.rssSlopeMiBPerWave)).toBe(true)
    expect(report.isRssWithinBudget).toBe(true)
    expect(Number.isFinite(report.heapDeltaMiB)).toBe(true)
    expect(report.isMemoryStable).toBe(true)
  })

  it('converges 100% of concurrent AbortSignal storm turns in < 1s with zero orphan tool calls or leaked handles', async () => {
    const report = await runChaosScriptJson<AbortStormReport>(ABORT_STORM_SCRIPT, [
      '--scale=ci',
      '--turns',
      String(ABORT_STORM_TURN_COUNT),
      '--min-abort-ms',
      String(ABORT_STORM_MIN_MS),
      '--max-abort-ms',
      String(ABORT_STORM_MAX_MS),
      '--seed',
      String(ABORT_STORM_SEED),
    ])

    expect(report.scenario).toBe('abort-storm')
    expect(report.scale).toBe('ci')
    expect(report.isPassed).toBe(true)
    expect(report.turnCount).toBe(ABORT_STORM_TURN_COUNT)
    expect(report.concurrency).toBe(ABORT_STORM_TURN_COUNT)
    expect(report.maxConvergenceMs).toBeLessThan(ABORT_CONVERGENCE_BUDGET_MS)
    expect(report.totalToolCalls).toBeGreaterThan(0)
    expect(report.orphanToolCallCount).toBe(0)
    expect(report.orphanToolCalls).toBe(0)
    expect(report.stuckRunningSessionCount).toBe(0)
    expect(report.leakedHandleCount).toBe(0)
    expect(report.leakedHandles).toBe(0)
    expect(report.hotUnloadInjectedCount).toBeGreaterThanOrEqual(1)
  })

  it('recovers real SIGKILL-terminated running sessions and expired approvals idempotently in < 500ms', async () => {
    const report = await runChaosScriptJson<SigkillRecoveryReport>(SIGKILL_RECOVERY_SCRIPT, [
      '--scale=ci',
      '--sessions',
      String(SIGKILL_SESSION_COUNT),
    ])

    expect(report.scenario).toBe('sigkill-recovery')
    expect(report.scale).toBe('ci')
    expect(report.isPassed).toBe(true)
    expect(report.recoveryDurationMs).toBeLessThan(SIGKILL_RECOVERY_BUDGET_MS)
    expect(report.recoveredSessionCount).toBe(SIGKILL_SESSION_COUNT)
    expect(report.recoveredToolCallCount).toBe(SIGKILL_SESSION_COUNT)
    expect(report.expiredApprovalCount).toBeGreaterThanOrEqual(1)
    expect(report.secondPassRecoveredSessions).toBe(0)
    expect(report.secondPassRecoveredToolCalls).toBe(0)
    expect(report.secondPassEventDelta).toBe(0)
    expect(report.idempotentDelta).toBe(0)
    expect(report.isIdempotent).toBe(true)
    expect(report.isAllSessionsIdle).toBe(true)
    expect(report.isAllFollowUpsSucceeded).toBe(true)
    expect(report.isToolOutcomeUnknownProjected).toBe(true)
  })
})
