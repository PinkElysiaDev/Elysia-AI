import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type ElysiaRootConfig,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import {
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  ChannelType,
  type Element,
  h,
  type InboundMessageEvent,
  LoginStatus,
  MessageEncoder,
  ProtocolService,
  type SendOptions,
} from '@elysia-ai/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  CommandErrorCode,
  CommandServiceImpl,
  computeMinimumCronIntervalMs,
  computeNextCronRunAt,
  computeRetryBackoffMs,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  InvocationSource,
  JobStatus,
  MisfirePolicy,
  PermissionErrorCode,
  PermissionServiceImpl,
  parseCronExpression,
  REMINDER_TOOL_NAME,
  RuntimeServiceImpl,
  SchedulerErrorCode,
  SchedulerServiceImpl,
  type SchedulerServiceOptions,
  ScheduleType,
} from '../src/index.ts'

const MEMBER_RANK = 10
const ADMIN_RANK = 100
const DEFAULT_FAILOVER_GRACE_MS = 30_000
const DEFAULT_LOG_RING_SIZE = 1_000
const DEFAULT_DRAIN_MS = 5_000
const DEFAULT_HARD_MS = 10_000
const DEFAULT_WEBUI_PORT = 5140
const DEFAULT_MAX_STEPS = 24
const DEFAULT_MAX_TURNS = 8
const DEFAULT_TEMPERATURE = 0.7
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000
const MINUTE_MS = 60_000
const FIVE_MINUTES_MS = 5 * MINUTE_MS
const TEN_MINUTES_MS = 10 * MINUTE_MS
const ONE_SECOND_MS = 1_000
const CONCURRENT_POLL_RACE_COUNT = 5
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 10_000
const SHORT_JOB_TIMEOUT_MS = 40
const LONG_HANG_MS = 5_000
const MAX_QUOTA_FOR_TEST = 2
const BASE_FIXED_EPOCH_MS = Date.UTC(2026, 5, 10, 8, 0, 0)
const AFTER_LEAK_CHECK_COUNT = 200
const AFTER_CANCEL_DELAY_MS = 10
const AFTER_SETTLE_WAIT_MS = 40
const REMINDER_CANCEL_REASON = 'outbound_moderation_blocked'
const REMINDER_HANDLER_KEY = 'core:reminder'
const DEFAULT_TEST_MAX_RETRIES = 3

const DEFAULT_BOT_CAPS: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 4_000,
  safeChunkLength: 3_500,
  recommendedRatePerSec: 5,
})

interface CapturedSendRecord {
  readonly target: ChannelTarget
  readonly elements: readonly Element[]
  readonly text: string
}

class CaptureSchedulerEncoder extends MessageEncoder {
  private readonly onFlush: (elements: readonly Element[], text: string) => string
  private readonly collectedElements: Element[] = []
  private readonly collectedParts: string[] = []

  constructor(
    bot: Bot,
    target: ChannelTarget,
    options: SendOptions,
    onFlush: (elements: readonly Element[], text: string) => string,
  ) {
    super(bot, target, options)
    this.onFlush = onFlush
  }

  protected async visit(element: Element): Promise<void> {
    this.collectedElements.push(element)
    this.collectedParts.push(h.toPlainText(element))
  }

  async flush(): Promise<void> {
    const text = this.collectedParts.join('')
    const elements = [...this.collectedElements]
    this.collectedParts.length = 0
    this.collectedElements.length = 0
    if (elements.length === 0) return
    this.results.push(this.onFlush(elements, text))
  }
}

class SchedulerTestBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities: BotCapabilities = DEFAULT_BOT_CAPS
  readonly sent: CapturedSendRecord[] = []
  private messageSeq = 1

  constructor(ctx: Context, platform: string, botId: string) {
    super(ctx)
    this.platform = platform
    this.botId = botId
  }

  createEncoder(target: ChannelTarget, options: SendOptions = {}): MessageEncoder {
    return new CaptureSchedulerEncoder(this, target, options, (elements, text) => {
      this.sent.push({ target, elements, text })
      return `sched-msg-${String(this.messageSeq++)}`
    })
  }
}

class StubSchedulerConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context, dbUrl: string = SQLITE_MEMORY_PATH) {
    super(ctx, StubSchedulerConfigService.provide)
    const config: ElysiaRootConfig = {
      schemaVersion: 1,
      runtime: {
        prefixes: ['/'],
        nicknames: ['Elysia'],
        defaultLocale: 'zh-CN',
        selfMessagePolicy: 'observe-only',
        strictSecrets: false,
        permissionLevels: [
          { id: 'blocked', label: 'Blocked', rank: 0 },
          { id: 'member', label: 'Member', rank: MEMBER_RANK, tierAlias: 'member' },
          { id: 'admin', label: 'Admin', rank: ADMIN_RANK, tierAlias: 'admin' },
        ],
        defaultChannelRouting: {
          mode: 'shared',
          fallback: 'claim',
          allowMentionOverride: true,
          failoverGraceMs: DEFAULT_FAILOVER_GRACE_MS,
        },
        log: { level: 'debug', ringBufferSize: DEFAULT_LOG_RING_SIZE, file: { enabled: false } },
        shutdown: { drainTimeoutMs: DEFAULT_DRAIN_MS, hardTimeoutMs: DEFAULT_HARD_MS },
      },
      database: { dialect: 'sqlite', url: dbUrl, pool: { max: 1 } },
      webui: {
        enabled: false,
        host: '127.0.0.1',
        port: DEFAULT_WEBUI_PORT,
        auth: { mode: 'token' },
      },
      agent: {
        defaultModel: 'anthropic/claude-sonnet-4-5',
        maxStepsPerTurn: DEFAULT_MAX_STEPS,
        maxConcurrentTurns: DEFAULT_MAX_TURNS,
        defaultTemperature: DEFAULT_TEMPERATURE,
        toolsSecurity: { approvalTimeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS },
      },
      entries: [],
    }
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'scheduler-test',
      loadedAt: Date.now(),
      data: config,
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'scheduler-test', rawJsonc: '{}', data: {} }
  }
  getSecret(): string | undefined {
    return undefined
  }
  async setSecret(): Promise<void> {}
  async deleteSecret(): Promise<boolean> {
    return false
  }
  listSecretKeys(): readonly string[] {
    return []
  }
  validate() {
    return { ok: true, issues: [] }
  }
  async patch(): Promise<never> {
    throw new Error('not implemented')
  }
  async reloadFromDisk(): Promise<never> {
    throw new Error('not implemented')
  }
  watch() {
    return () => {}
  }
}

const activeHandles: KernelHandle[] = []
const tempDirs: string[] = []

function createTempSqliteFileUrl(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'elysia-scheduler-test-'))
  tempDirs.push(dir)
  return `file:${path.join(dir, 'scheduler.sqlite')}`
}

async function createSchedulerHarness(options?: {
  readonly dbUrl?: string
  readonly schedulerOptions?: SchedulerServiceOptions
  readonly shouldMountCommands?: boolean
}) {
  const handle = createKernel({
    rootDir: '/virtual/scheduler-persistent-test',
    logLevel: LogLevel.DEBUG,
    ringBufferSize: DEFAULT_LOG_RING_SIZE,
    logDestination: { write() {} },
  })
  activeHandles.push(handle)
  await handle.mountRootChild(
    RootChildGroup.CONTROL_PLANE,
    StubSchedulerConfigService,
    options?.dbUrl ?? SQLITE_MEMORY_PATH,
  )
  await handle.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await handle.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
  await handle.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
  if (options?.shouldMountCommands !== false) {
    await handle.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)
  }
  await handle.mountRootChild(RootChildGroup.BUSINESS, SchedulerServiceImpl, {
    isPollingEnabled: false,
    ...options?.schedulerOptions,
  })

  const ctx = handle.root
  const bot = new SchedulerTestBot(ctx, 'onebot', 'bot-1')
  bot.setStatus(LoginStatus.ONLINE)
  ctx.protocol.registerBot(bot)

  return { handle, ctx, bot }
}

function makeChatEvent(input: {
  readonly text: string
  readonly userId?: string
  readonly channelId?: string
  readonly guildId?: string
}): InboundMessageEvent {
  const userId = input.userId ?? 'u-member-1'
  const channelId = input.channelId ?? 'grp-room-1'
  const guildId = input.guildId ?? 'g-1'
  return {
    eventId: `evt-${Math.random().toString(36).slice(2)}`,
    type: 'message',
    platform: 'onebot',
    botId: 'bot-1',
    timestamp: Date.now(),
    target: { platform: 'onebot', botId: 'bot-1', channelId, guildId, isDirect: false },
    message: {
      id: `msg-${Math.random().toString(36).slice(2)}`,
      elements: [h.text(input.text)],
      text: input.text,
      channel: { id: channelId, type: ChannelType.TEXT, name: 'General', guildId },
      author: { user: { id: userId, name: 'Alice', isBot: false }, isSelf: false },
      createdAt: Date.now(),
    },
    author: { user: { id: userId, name: 'Alice', isBot: false }, isSelf: false },
  }
}

function createMemberPrincipal(userId: string) {
  return Object.freeze({
    userId: userId as never,
    platform: 'onebot',
    platformUid: `qq_${userId}`,
    displayName: 'Alice',
    level: MEMBER_RANK,
    levelId: 'member',
    flags: 0,
    locale: 'zh-CN',
    isBound: true,
    isSelf: false,
    isBot: false,
    roles: Object.freeze([]),
  })
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    if (handle !== undefined && !handle.isShuttingDown()) {
      await handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Persistent CAS SchedulerService (W4A-4B)', () => {
  it('T-425-05: enforces atomic CAS claiming across 5 concurrent polls and dual independent scheduler instances', async () => {
    const dbUrl = createTempSqliteFileUrl()
    let nowMs = BASE_FIXED_EPOCH_MS

    const instanceA = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: { now: () => nowMs },
    })
    const instanceB = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: { now: () => nowMs },
    })

    const executions: string[] = []
    instanceA.ctx.scheduler.registerHandler('dual:once', async ({ job }) => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      executions.push(`A:${job.id}`)
    })
    instanceB.ctx.scheduler.registerHandler('dual:once', async ({ job }) => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      executions.push(`B:${job.id}`)
    })

    const onceJob = await instanceA.ctx.scheduler.schedulePersistent({
      name: 'cas-once-job',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'dual:once',
      payload: { tag: 'critical' },
    })

    nowMs += ONE_SECOND_MS
    const dualReports = await Promise.all([
      instanceA.ctx.scheduler.pollAndExecuteDueJobs(),
      instanceB.ctx.scheduler.pollAndExecuteDueJobs(),
      instanceA.ctx.scheduler.pollAndExecuteDueJobs(),
      instanceB.ctx.scheduler.pollAndExecuteDueJobs(),
      instanceA.ctx.scheduler.pollAndExecuteDueJobs(),
    ])

    expect(executions).toHaveLength(1)
    const totalClaimed = dualReports.reduce((sum, report) => sum + report.claimedCount, 0)
    const totalSucceeded = dualReports.reduce((sum, report) => sum + report.succeededCount, 0)
    expect(totalClaimed).toBe(1)
    expect(totalSucceeded).toBe(1)

    const saved = await instanceA.ctx.scheduler.getJob(onceJob.id)
    expect(saved?.status).toBe(JobStatus.COMPLETED)
    expect(saved?.nextRunAt).toBeNull()
    expect(saved?.lastRunAt).toBe(nowMs)

    // Single-instance 5-way race verification
    let raceCount = 0
    instanceA.ctx.scheduler.registerHandler('single:race', async () => {
      raceCount += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    const raceJob = await instanceA.ctx.scheduler.schedulePersistent({
      name: 'single-race-once',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'single:race',
    })
    nowMs += ONE_SECOND_MS
    await Promise.all(
      Array.from({ length: CONCURRENT_POLL_RACE_COUNT }, () =>
        instanceA.ctx.scheduler.pollAndExecuteDueJobs(),
      ),
    )
    expect(raceCount).toBe(1)
    expect((await instanceA.ctx.scheduler.getJob(raceJob.id))?.status).toBe(JobStatus.COMPLETED)
  })

  it('T-425-06: applies exponential backoff retries, resets on success, fails exhausted once, rolls over cron, and enforces timeout', async () => {
    let nowMs = BASE_FIXED_EPOCH_MS
    const { ctx } = await createSchedulerHarness({
      schedulerOptions: {
        now: () => nowMs,
        random: () => 0,
        retryBaseDelayMs: BACKOFF_BASE_MS,
        retryMaxBackoffMs: BACKOFF_MAX_MS,
        retryJitterRatio: 0,
        jobTimeoutMs: SHORT_JOB_TIMEOUT_MS,
      },
    })

    // Deterministic backoff progression: 1s -> 2s -> 4s -> 8s -> capped at 10s
    expect(
      computeRetryBackoffMs(0, {
        baseDelayMs: BACKOFF_BASE_MS,
        maxBackoffMs: BACKOFF_MAX_MS,
        random: () => 0,
      }),
    ).toBe(1_000)
    expect(
      computeRetryBackoffMs(1, {
        baseDelayMs: BACKOFF_BASE_MS,
        maxBackoffMs: BACKOFF_MAX_MS,
        random: () => 0,
      }),
    ).toBe(2_000)
    expect(
      computeRetryBackoffMs(2, {
        baseDelayMs: BACKOFF_BASE_MS,
        maxBackoffMs: BACKOFF_MAX_MS,
        random: () => 0,
      }),
    ).toBe(4_000)
    expect(
      computeRetryBackoffMs(4, {
        baseDelayMs: BACKOFF_BASE_MS,
        maxBackoffMs: BACKOFF_MAX_MS,
        random: () => 0,
      }),
    ).toBe(10_000)

    let flakyAttempts = 0
    ctx.scheduler.registerHandler('flaky:succeed3', () => {
      flakyAttempts += 1
      if (flakyAttempts < 3) throw new Error(`transient failure #${String(flakyAttempts)}`)
    })
    ctx.scheduler.registerHandler('always:fail', () => {
      throw new Error('permanent upstream outage')
    })
    ctx.scheduler.registerHandler('hang:timeout', async () => {
      await new Promise((resolve) => setTimeout(resolve, LONG_HANG_MS))
    })

    const flakyOnce = await ctx.scheduler.schedulePersistent({
      name: 'flaky-once',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'flaky:succeed3',
      maxRetries: 3,
    })

    // Attempt 1 fails -> retry_count=1, next_run_at = now + 1000ms
    nowMs += ONE_SECOND_MS
    await ctx.scheduler.pollAndExecuteDueJobs()
    const afterFail1 = await ctx.scheduler.getJob(flakyOnce.id)
    expect(afterFail1?.status).toBe(JobStatus.ACTIVE)
    expect(afterFail1?.retryCount).toBe(1)
    expect(afterFail1?.lastError).toContain('transient failure #1')
    expect(afterFail1?.nextRunAt).toBe(nowMs + 1_000)

    // Attempt 2 fails -> retry_count=2, next_run_at = now + 2000ms
    nowMs += 1_000
    await ctx.scheduler.pollAndExecuteDueJobs()
    const afterFail2 = await ctx.scheduler.getJob(flakyOnce.id)
    expect(afterFail2?.retryCount).toBe(2)
    expect(afterFail2?.nextRunAt).toBe(nowMs + 2_000)

    // Attempt 3 succeeds -> completed and retry_count reset to 0
    nowMs += 2_000
    await ctx.scheduler.pollAndExecuteDueJobs()
    const afterSuccess = await ctx.scheduler.getJob(flakyOnce.id)
    expect(afterSuccess?.status).toBe(JobStatus.COMPLETED)
    expect(afterSuccess?.retryCount).toBe(0)
    expect(afterSuccess?.lastError).toBeNull()

    // Exhausted once job -> failed; exhausted cron job -> rolls over to next cycle
    const doomedOnce = await ctx.scheduler.schedulePersistent({
      name: 'doomed-once',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'always:fail',
      maxRetries: 1,
    })
    const doomedCron = await ctx.scheduler.schedulePersistent({
      name: 'doomed-cron',
      scheduleType: ScheduleType.CRON,
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      handlerKey: 'always:fail',
      maxRetries: 1,
    })

    nowMs = Math.max(nowMs + ONE_SECOND_MS, doomedCron.nextRunAt ?? nowMs)
    await ctx.scheduler.pollAndExecuteDueJobs() // initial attempt (retry 0 -> 1)
    nowMs += BACKOFF_BASE_MS
    await ctx.scheduler.pollAndExecuteDueJobs() // retry 1 exhausted

    const finalOnce = await ctx.scheduler.getJob(doomedOnce.id)
    expect(finalOnce?.status).toBe(JobStatus.FAILED)
    expect(finalOnce?.nextRunAt).toBeNull()
    expect(finalOnce?.lastError).toContain('permanent upstream outage')

    const finalCron = await ctx.scheduler.getJob(doomedCron.id)
    expect(finalCron?.status).toBe(JobStatus.ACTIVE)
    expect(finalCron?.retryCount).toBe(0)
    expect(finalCron?.nextRunAt).toBeGreaterThan(nowMs)

    // Timeout enforcement even when handler ignores AbortSignal
    const hangingJob = await ctx.scheduler.schedulePersistent({
      name: 'hanging-job',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'hang:timeout',
      maxRetries: 0,
    })
    nowMs += ONE_SECOND_MS
    await ctx.scheduler.pollAndExecuteDueJobs()
    const timedOut = await ctx.scheduler.getJob(hangingJob.id)
    expect(timedOut?.status).toBe(JobStatus.FAILED)
    expect(timedOut?.lastError).toContain('timed out')
  })

  it('T-425-07: reclaims zombie running jobs on restart and enforces skip vs catch-up-once misfire policies', async () => {
    const dbUrl = createTempSqliteFileUrl()
    const bootTimeMs = Date.UTC(2026, 5, 10, 10, 0, 0)
    const restartTimeMs = Date.UTC(2026, 5, 10, 12, 0, 0) // 2 hours (24 five-minute cycles) later

    // Phase 1: seed jobs and simulate process crash leaving zombie running + overdue jobs
    const firstBoot = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: { now: () => bootTimeMs },
    })

    const catchUpCron = await firstBoot.ctx.scheduler.schedulePersistent({
      name: 'catchup-cron-10-cycles',
      scheduleType: ScheduleType.CRON,
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      handlerKey: 'recovery:probe',
      misfirePolicy: MisfirePolicy.CATCH_UP_ONCE,
    })
    const skipCron = await firstBoot.ctx.scheduler.schedulePersistent({
      name: 'skip-cron-10-cycles',
      scheduleType: ScheduleType.CRON,
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      handlerKey: 'recovery:probe',
      misfirePolicy: MisfirePolicy.SKIP,
    })
    const skipOnce = await firstBoot.ctx.scheduler.schedulePersistent({
      name: 'skip-once-overdue',
      scheduleType: ScheduleType.ONCE,
      runAt: bootTimeMs + FIVE_MINUTES_MS,
      handlerKey: 'recovery:probe',
      misfirePolicy: MisfirePolicy.SKIP,
    })
    const zombieCatchUp = await firstBoot.ctx.scheduler.schedulePersistent({
      name: 'zombie-running-catchup',
      scheduleType: ScheduleType.ONCE,
      runAt: bootTimeMs + MINUTE_MS,
      handlerKey: 'recovery:probe',
      misfirePolicy: MisfirePolicy.CATCH_UP_ONCE,
    })
    const zombieSkip = await firstBoot.ctx.scheduler.schedulePersistent({
      name: 'zombie-running-skip',
      scheduleType: ScheduleType.ONCE,
      runAt: bootTimeMs + MINUTE_MS,
      handlerKey: 'recovery:probe',
      misfirePolicy: MisfirePolicy.SKIP,
    })

    // Simulate crash while zombie jobs were mid-flight (status = 'running', old updated_at)
    await firstBoot.ctx.db.kysely
      .updateTable('scheduled_jobs')
      .set({ status: JobStatus.RUNNING, updated_at: bootTimeMs + MINUTE_MS })
      .where('id', 'in', [zombieCatchUp.id, zombieSkip.id])
      .execute()

    await firstBoot.handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })

    // Phase 2: restart SchedulerService 2 hours later -> automatic recovery on init
    const secondBoot = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: { now: () => restartTimeMs },
    })

    const report = secondBoot.ctx.scheduler.lastRecoveryReport
    expect(report).not.toBeNull()
    expect(report?.reclaimedRunningJobIds).toContain(zombieCatchUp.id)
    expect(report?.reclaimedRunningJobIds).toContain(zombieSkip.id)
    expect(report?.skippedCronJobIds).toContain(skipCron.id)
    expect(report?.skippedOnceJobIds).toContain(skipOnce.id)
    expect(report?.skippedOnceJobIds).toContain(zombieSkip.id)
    expect(report?.catchUpPendingJobIds).toContain(catchUpCron.id)
    expect(report?.catchUpPendingJobIds).toContain(zombieCatchUp.id)

    const ranIds: string[] = []
    secondBoot.ctx.scheduler.registerHandler('recovery:probe', ({ job }) => {
      ranIds.push(job.id)
    })

    // Poll twice at restartTimeMs: catch-up jobs must fire STRICTLY ONCE (no 24x storm!)
    await secondBoot.ctx.scheduler.pollAndExecuteDueJobs()
    await secondBoot.ctx.scheduler.pollAndExecuteDueJobs()

    expect(ranIds.sort()).toEqual([catchUpCron.id, zombieCatchUp.id].sort())
    expect(ranIds).not.toContain(skipCron.id)
    expect(ranIds).not.toContain(skipOnce.id)
    expect(ranIds).not.toContain(zombieSkip.id)

    const afterCatchUpCron = await secondBoot.ctx.scheduler.getJob(catchUpCron.id)
    expect(afterCatchUpCron?.status).toBe(JobStatus.ACTIVE)
    expect(afterCatchUpCron?.nextRunAt).toBe(Date.UTC(2026, 5, 10, 12, 5, 0))

    const afterSkipCron = await secondBoot.ctx.scheduler.getJob(skipCron.id)
    expect(afterSkipCron?.status).toBe(JobStatus.ACTIVE)
    expect(afterSkipCron?.nextRunAt).toBe(Date.UTC(2026, 5, 10, 12, 5, 0))

    const afterSkipOnce = await secondBoot.ctx.scheduler.getJob(skipOnce.id)
    expect(afterSkipOnce?.status).toBe(JobStatus.FAILED)
    expect(afterSkipOnce?.lastError).toBe('MISFIRED_SKIPPED')

    const afterZombieCatchUp = await secondBoot.ctx.scheduler.getJob(zombieCatchUp.id)
    expect(afterZombieCatchUp?.status).toBe(JobStatus.COMPLETED)
  })

  it('T-425-08: delivers /remind and scheduler.create_reminder via persisted ChannelTarget across restart and enforces anti-abuse guards', async () => {
    const dbUrl = createTempSqliteFileUrl()
    let nowMs = Date.UTC(2026, 5, 10, 0, 0, 0) // 2026-06-10T08:00:00+08:00

    const boot1 = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: {
        now: () => nowMs,
        maxRemindersPerUser: MAX_QUOTA_FOR_TEST,
      },
    })

    // 1. Verify /remind is exposed as tool `scheduler.create_reminder` with valid JSON Schema
    const exposed = boot1.ctx.commands.listExposedTools()
    const reminderTool = exposed.find((item) => item.toolName === REMINDER_TOOL_NAME)
    expect(reminderTool).toBeDefined()
    expect(reminderTool?.commandName).toBe('remind')
    expect(z.toJSONSchema(reminderTool?.argsSchema ?? z.object({}))).toMatchObject({
      type: 'object',
    })

    // Verify CommandService rejects invalid dotted tool names (trailing dot / double dot)
    expect(() =>
      boot1.ctx.commands.register({
        name: 'bad-dot-end',
        description: 'Invalid tool name',
        exposeAsTool: true,
        toolName: 'scheduler.',
        toolDescription: 'Bad trailing dot',
        handler: () => 'never',
      }),
    ).toThrowError(expect.objectContaining({ code: CommandErrorCode.INVALID_SPEC }))
    expect(() =>
      boot1.ctx.commands.register({
        name: 'bad-double-dot',
        description: 'Invalid double dot',
        exposeAsTool: true,
        toolName: 'scheduler..create',
        toolDescription: 'Bad double dot',
        handler: () => 'never',
      }),
    ).toThrowError(expect.objectContaining({ code: CommandErrorCode.INVALID_SPEC }))

    // 2. Human chat `/remind 10m 提醒大家开会` creates persisted reminder
    await boot1.ctx.runtime.dispatchInbound(
      makeChatEvent({
        text: '/remind 10m 提醒大家开会',
        userId: 'u-chat-1',
        channelId: 'grp-chat',
      }),
    )
    expect(boot1.bot.sent).toHaveLength(1)
    expect(boot1.bot.sent[0]?.text).toContain('已设置提醒')

    // 3. Agent tool programmatic invocation `scheduler.create_reminder` with mentionCreator
    const targetGroup: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'grp-meeting',
      guildId: 'g-meeting',
      isDirect: false,
    }
    const principal = createMemberPrincipal('user-agent-1')
    const triggerIso = '2026-06-10T09:00:00+08:00'
    const toolResult = await boot1.ctx.commands.invokeProgrammatic({
      commandName: 'remind',
      rawArgs: {
        content: '明早 9 点开会',
        scheduleType: ScheduleType.ONCE,
        runAtIso: triggerIso,
        timezone: 'Asia/Shanghai',
        mentionCreator: true,
      },
      target: targetGroup,
      principal,
      source: InvocationSource.TOOL,
    })
    expect(toolResult.ok).toBe(true)
    const createdJobId = (toolResult.output as { readonly jobId: string }).jobId

    // 4. Anti-abuse guards: sub-5-minute cron rejected, quota enforced, blocked user denied
    const spamCron = await boot1.ctx.commands.invokeProgrammatic({
      commandName: 'remind',
      rawArgs: {
        content: '每分钟刷屏',
        scheduleType: ScheduleType.CRON,
        cronExpr: '*/2 * * * *',
      },
      target: targetGroup,
      principal,
      source: InvocationSource.TOOL,
    })
    expect(spamCron.ok).toBe(false)
    expect(spamCron.errorCode).toBe(SchedulerErrorCode.CRON_INTERVAL_TOO_SHORT)

    // Create 2nd valid reminder to hit MAX_QUOTA_FOR_TEST = 2, then 3rd fails with QUOTA_EXCEEDED
    const secondValid = await boot1.ctx.commands.invokeProgrammatic({
      commandName: 'remind',
      rawArgs: {
        content: '每5分钟喝水',
        scheduleType: ScheduleType.CRON,
        cronExpr: '*/5 * * * *',
      },
      target: targetGroup,
      principal,
      source: InvocationSource.TOOL,
    })
    expect(secondValid.ok).toBe(true)

    const overQuota = await boot1.ctx.commands.invokeProgrammatic({
      commandName: 'remind',
      rawArgs: {
        content: '第3条超配额提醒',
        scheduleType: ScheduleType.ONCE,
        delaySeconds: 600,
      },
      target: targetGroup,
      principal,
      source: InvocationSource.TOOL,
    })
    expect(overQuota.ok).toBe(false)
    expect(overQuota.errorCode).toBe(SchedulerErrorCode.QUOTA_EXCEEDED)

    // Blocked user denied by ctx.permissions
    const denied = await boot1.ctx.commands.invokeProgrammatic({
      commandName: 'remind',
      rawArgs: { content: '未授权', delaySeconds: 60 },
      target: targetGroup,
      principal: { ...principal, level: 0, levelId: 'blocked' },
      source: InvocationSource.TOOL,
    })
    expect(denied.ok).toBe(false)
    expect(denied.errorCode).toBe(PermissionErrorCode.DENIED)

    // 5. Simulate full process restart before reminder fires, then advance clock to 09:00+08:00
    await boot1.handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })

    nowMs = Date.parse(triggerIso)
    const boot2 = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: { now: () => nowMs },
    })

    await boot2.ctx.scheduler.pollAndExecuteDueJobs()

    const meetingPush = boot2.bot.sent.find(
      (msg) => msg.target.channelId === 'grp-meeting' && msg.text.includes('明早 9 点开会'),
    )
    expect(meetingPush).toBeDefined()
    expect(meetingPush?.elements.some((el) => el.type === 'at')).toBe(true)

    const chatPush = boot2.bot.sent.find(
      (msg) => msg.target.channelId === 'grp-chat' && msg.text.includes('提醒大家开会'),
    )
    expect(chatPush).toBeDefined()

    const completedJob = await boot2.ctx.scheduler.getJob(createdJobId)
    expect(completedJob?.status).toBe(JobStatus.COMPLETED)
  })

  it('pauses jobs with unregistered handlers, prevents cancelled running jobs from resurrecting, and handles DST / 7/2 cron rules', async () => {
    let nowMs = BASE_FIXED_EPOCH_MS
    const { ctx } = await createSchedulerHarness({
      schedulerOptions: { now: () => nowMs },
    })

    // 1. Missing handler gracefully transitions to paused (not deleted/failed) and auto-resumes on registerHandler
    const orphanJob = await ctx.scheduler.schedulePersistent({
      name: 'plugin-offline-job',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'future:plugin',
    })
    nowMs += ONE_SECOND_MS
    const pausedReport = await ctx.scheduler.pollAndExecuteDueJobs()
    expect(pausedReport.pausedCount).toBe(1)
    const pausedState = await ctx.scheduler.getJob(orphanJob.id)
    expect(pausedState?.status).toBe(JobStatus.PAUSED)
    expect(pausedState?.lastError).toContain('HANDLER_NOT_REGISTERED:future:plugin')

    let resumedRan = 0
    ctx.scheduler.registerHandler('future:plugin', () => {
      resumedRan += 1
    })
    const autoResumedState = await ctx.scheduler.getJob(orphanJob.id)
    expect(autoResumedState?.status).toBe(JobStatus.ACTIVE)
    expect(autoResumedState?.lastError).toBeNull()
    await ctx.scheduler.pollAndExecuteDueJobs()
    expect(resumedRan).toBe(1)
    expect((await ctx.scheduler.getJob(orphanJob.id))?.status).toBe(JobStatus.COMPLETED)

    // 2. Cancelling a running job aborts it and prevents completion from resurrecting status
    let releaseHandler!: () => void
    let isSignalAborted = false
    ctx.scheduler.registerHandler('slow:cancelable', async ({ signal }) => {
      await new Promise<void>((resolve) => {
        releaseHandler = resolve
        signal.addEventListener('abort', () => {
          isSignalAborted = true
        })
      })
    })
    const cancelJob = await ctx.scheduler.schedulePersistent({
      name: 'cancel-in-flight',
      scheduleType: ScheduleType.CRON,
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      handlerKey: 'slow:cancelable',
    })
    nowMs = cancelJob.nextRunAt ?? nowMs + TEN_MINUTES_MS
    const pollPromise = ctx.scheduler.pollAndExecuteDueJobs()
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(await ctx.scheduler.cancel(cancelJob.id)).toBe(true)
    releaseHandler()
    const cancelPollReport = await pollPromise
    expect(isSignalAborted).toBe(true)
    expect(cancelPollReport.succeededCount).toBe(0)
    expect(cancelPollReport.failedCount).toBe(0)
    expect((await ctx.scheduler.getJob(cancelJob.id))?.status).toBe(JobStatus.CANCELLED)

    // Cancelling a running job whose handler subsequently throws must NOT count as failed
    let rejectHandler!: (err: Error) => void
    ctx.scheduler.registerHandler('slow:cancel-throw', async () => {
      await new Promise<void>((_, reject) => {
        rejectHandler = reject
      })
    })
    const cancelThrowJob = await ctx.scheduler.schedulePersistent({
      name: 'cancel-in-flight-throw',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'slow:cancel-throw',
    })
    nowMs += ONE_SECOND_MS
    const throwPollPromise = ctx.scheduler.pollAndExecuteDueJobs()
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(await ctx.scheduler.cancel(cancelThrowJob.id)).toBe(true)
    rejectHandler(new Error('aborted after cancellation'))
    const cancelThrowReport = await throwPollPromise
    expect(cancelThrowReport.succeededCount).toBe(0)
    expect(cancelThrowReport.failedCount).toBe(0)
    expect((await ctx.scheduler.getJob(cancelThrowJob.id))?.status).toBe(JobStatus.CANCELLED)

    // 3. Cron DST spring-forward (America/New_York 2026-03-08 02:00 jumps to 03:00) & 7/2 Sunday step
    expect([...parseCronExpression('0 0 * * 7/2').daysOfWeek].sort()).toEqual([0, 2, 4, 6])
    const beforeDst = Date.UTC(2026, 2, 8, 6, 30, 0) // 01:30 EST
    const nextAfterDst = computeNextCronRunAt('30 3 * * *', beforeDst, 'America/New_York')
    expect(nextAfterDst).toBe(Date.UTC(2026, 2, 8, 7, 30, 0)) // 03:30 EDT (UTC-4)
    expect(computeMinimumCronIntervalMs('*/5 * * * *', nowMs, 'UTC')).toBe(FIVE_MINUTES_MS)
    expect(computeMinimumCronIntervalMs('58,0 * * * *', nowMs, 'UTC')).toBe(2 * MINUTE_MS)
  })

  it('releases leases on graceful shutdown, reclaims expired leases during polling, serializes concurrent /remind quotas, and blocks sampling-blind-spot cron spam', async () => {
    const dbUrl = createTempSqliteFileUrl()
    let nowMs = Date.UTC(2026, 5, 10, 0, 0, 0)
    const leaseTimeoutMs = FIVE_MINUTES_MS

    // --- 1. Analytical Cron anti-spam bounds (Finding #4) ---
    expect(
      computeMinimumCronIntervalMs('0,30,59 0,2,4,6,8,10,12,14,16,18,20,22,23 * * *', nowMs, 'UTC'),
    ).toBe(MINUTE_MS)
    expect(
      computeMinimumCronIntervalMs('0,6,12,18,24,30,36,42,48,54,59 0,2,4,5 * * *', nowMs, 'UTC'),
    ).toBe(MINUTE_MS)
    expect(computeMinimumCronIntervalMs('59,0 23,0 * * *', nowMs, 'UTC')).toBe(MINUTE_MS)
    expect(computeMinimumCronIntervalMs('59,0 23,0 * * 1,2', nowMs, 'UTC')).toBe(MINUTE_MS)
    expect(computeMinimumCronIntervalMs('59,0 23,0 31,1 12,1 *', nowMs, 'UTC')).toBe(MINUTE_MS)
    // Non-consecutive day schedules must NOT be falsely rejected as 1-minute wraps
    expect(computeMinimumCronIntervalMs('59,0 23,0 * * 1', nowMs, 'UTC')).toBe(59 * MINUTE_MS)
    expect(computeMinimumCronIntervalMs('59,0 23,0 28,1 3,4 *', nowMs, 'UTC')).toBe(59 * MINUTE_MS)

    const boot1 = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: {
        now: () => nowMs,
        leaseTimeoutMs,
        shutdownGraceMs: 40,
        maxRemindersPerUser: MAX_QUOTA_FOR_TEST,
      },
    })

    const targetGroup: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'grp-quota',
      guildId: 'g-quota',
      isDirect: false,
    }
    const principal = createMemberPrincipal('user-burst-1')

    // Reject late-day 1-minute cross-hour spam expression via /remind
    const lateDaySpam = await boot1.ctx.commands.invokeProgrammatic({
      commandName: 'remind',
      rawArgs: {
        content: '绕过采样窗口刷屏',
        scheduleType: ScheduleType.CRON,
        cronExpr: '0,30,59 0,2,4,6,8,10,12,14,16,18,20,22,23 * * *',
      },
      target: targetGroup,
      principal,
      source: InvocationSource.TOOL,
    })
    expect(lateDaySpam.ok).toBe(false)
    expect(lateDaySpam.errorCode).toBe(SchedulerErrorCode.CRON_INTERVAL_TOO_SHORT)

    // --- 2. Concurrent /remind quota atomicity (Finding #3) ---
    const burstResults = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        boot1.ctx.commands.invokeProgrammatic({
          commandName: 'remind',
          rawArgs: {
            content: `并发提醒 #${String(idx + 1)}`,
            scheduleType: ScheduleType.ONCE,
            delaySeconds: 600 + idx * 60,
          },
          target: targetGroup,
          principal,
          source: InvocationSource.TOOL,
        }),
      ),
    )
    const burstSucceeded = burstResults.filter((res) => res.ok)
    const burstQuotaRejected = burstResults.filter(
      (res) => !res.ok && res.errorCode === SchedulerErrorCode.QUOTA_EXCEEDED,
    )
    expect(burstSucceeded).toHaveLength(MAX_QUOTA_FOR_TEST)
    expect(burstQuotaRejected).toHaveLength(4)

    // --- 3. Graceful shutdown lease release (both abort-aware and hung handler, Finding #2a) ---
    let abortAwareStarted!: () => void
    const abortAwareGate = new Promise<void>((resolve) => {
      abortAwareStarted = resolve
    })
    boot1.ctx.scheduler.registerHandler('shutdown:abort-aware', async ({ signal }) => {
      abortAwareStarted()
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('shutdown abort')), { once: true })
      })
    })

    let hungStarted!: () => void
    const hungGate = new Promise<void>((resolve) => {
      hungStarted = resolve
    })
    boot1.ctx.scheduler.registerHandler('shutdown:ignores-signal', async () => {
      hungStarted()
      await new Promise<void>((resolve) => setTimeout(resolve, LONG_HANG_MS))
    })

    const abortAwareJob = await boot1.ctx.scheduler.schedulePersistent({
      name: 'graceful-abort-job',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'shutdown:abort-aware',
    })
    const hungJob = await boot1.ctx.scheduler.schedulePersistent({
      name: 'graceful-hung-job',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'shutdown:ignores-signal',
    })

    // Also seed crashed stale-running rows for fast-restart -> periodic lease reclaim (Finding #2b)
    const crashedCatchUp = await boot1.ctx.scheduler.schedulePersistent({
      name: 'crashed-catchup-fast-restart',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'recovery:periodic',
      misfirePolicy: MisfirePolicy.CATCH_UP_ONCE,
    })
    const crashedSkipOnce = await boot1.ctx.scheduler.schedulePersistent({
      name: 'crashed-skip-once-fast-restart',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + ONE_SECOND_MS,
      handlerKey: 'recovery:periodic',
      misfirePolicy: MisfirePolicy.SKIP,
    })
    const crashedSkipCron = await boot1.ctx.scheduler.schedulePersistent({
      name: 'crashed-skip-cron-fast-restart',
      scheduleType: ScheduleType.CRON,
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      handlerKey: 'recovery:periodic',
      misfirePolicy: MisfirePolicy.SKIP,
    })

    // Simulate those 3 jobs already stuck in 'running' right before shutdown
    nowMs += ONE_SECOND_MS
    await boot1.ctx.db.kysely
      .updateTable('scheduled_jobs')
      .set({ status: JobStatus.RUNNING, updated_at: nowMs })
      .where('id', 'in', [crashedCatchUp.id, crashedSkipOnce.id, crashedSkipCron.id])
      .execute()

    // Trigger both graceful-shutdown jobs so they are actively running during shutdown()
    const inFlightPoll = boot1.ctx.scheduler.pollAndExecuteDueJobs()
    await Promise.all([abortAwareGate, hungGate])
    await boot1.handle.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    await inFlightPoll

    // Fast restart only 5 seconds later (< 5-minute leaseTimeoutMs)
    nowMs += 5 * ONE_SECOND_MS
    const boot2 = await createSchedulerHarness({
      dbUrl,
      schedulerOptions: { now: () => nowMs, leaseTimeoutMs },
    })

    const fastRestartRan: string[] = []
    boot2.ctx.scheduler.registerHandler('shutdown:abort-aware', ({ job }) => {
      fastRestartRan.push(job.id)
    })
    boot2.ctx.scheduler.registerHandler('shutdown:ignores-signal', ({ job }) => {
      fastRestartRan.push(job.id)
    })
    boot2.ctx.scheduler.registerHandler('recovery:periodic', ({ job }) => {
      fastRestartRan.push(job.id)
    })

    // Gracefully released jobs run IMMEDIATELY on fast restart without waiting for leaseTimeoutMs
    await boot2.ctx.scheduler.pollAndExecuteDueJobs()
    expect(fastRestartRan).toContain(abortAwareJob.id)
    expect(fastRestartRan).toContain(hungJob.id)
    expect(fastRestartRan).not.toContain(crashedCatchUp.id)
    expect((await boot2.ctx.scheduler.getJob(crashedCatchUp.id))?.status).toBe(JobStatus.RUNNING)

    // Advance clock past leaseTimeoutMs -> periodic poll reclaims & reconciles crashed jobs!
    nowMs += leaseTimeoutMs
    await boot2.ctx.scheduler.pollAndExecuteDueJobs()

    expect(fastRestartRan).toContain(crashedCatchUp.id)
    expect(fastRestartRan).not.toContain(crashedSkipOnce.id)
    expect(fastRestartRan).not.toContain(crashedSkipCron.id)

    expect((await boot2.ctx.scheduler.getJob(crashedCatchUp.id))?.status).toBe(JobStatus.COMPLETED)
    expect((await boot2.ctx.scheduler.getJob(crashedSkipOnce.id))?.status).toBe(JobStatus.FAILED)
    expect((await boot2.ctx.scheduler.getJob(crashedSkipOnce.id))?.lastError).toBe(
      'MISFIRED_SKIPPED',
    )
    const recoveredSkipCron = await boot2.ctx.scheduler.getJob(crashedSkipCron.id)
    expect(recoveredSkipCron?.status).toBe(JobStatus.ACTIVE)
    expect(recoveredSkipCron?.nextRunAt).toBeGreaterThan(nowMs)
  })

  it('C28: enforces Vixie Cron DOM+DOW OR semantics, 6-field seconds, leap day 29 Feb, and DST fall-back deduplication', () => {
    // 1. Vixie Cron DOM + DOW OR semantics when both day fields are restricted
    const domAndDow = parseCronExpression('0 9 15 * 1')
    expect(domAndDow.isDomWildcard).toBe(false)
    expect(domAndDow.isDowWildcard).toBe(false)
    expect(domAndDow.hasSeconds).toBe(false)

    // Starting 2026-06-07 (Sunday) 00:00 UTC -> next run is Monday 2026-06-08 09:00 UTC (DOW=1, even though DOM!=15)
    expect(computeNextCronRunAt(domAndDow, Date.UTC(2026, 5, 7, 0, 0, 0), 'UTC')).toBe(
      Date.UTC(2026, 5, 8, 9, 0, 0),
    )
    // Starting 2026-07-14 (Tuesday) 00:00 UTC -> next run is Wednesday 2026-07-15 09:00 UTC (DOM=15, even though DOW!=1)
    expect(computeNextCronRunAt(domAndDow, Date.UTC(2026, 6, 14, 0, 0, 0), 'UTC')).toBe(
      Date.UTC(2026, 6, 15, 9, 0, 0),
    )

    // 2. Optional 6-field second-precision Cron
    const sixField = parseCronExpression('*/15 * * * * *')
    expect(sixField.hasSeconds).toBe(true)
    expect([...sixField.seconds].sort((a, b) => a - b)).toEqual([0, 15, 30, 45])
    const baseSecMs = Date.UTC(2026, 5, 10, 8, 0, 5)
    expect(computeNextCronRunAt(sixField, baseSecMs, 'UTC')).toBe(Date.UTC(2026, 5, 10, 8, 0, 15))
    expect(computeMinimumCronIntervalMs(sixField, baseSecMs, 'UTC')).toBe(15 * ONE_SECOND_MS)

    // 3. Leap day (Feb 29) across non-leap years within 4-year+ window
    expect(computeNextCronRunAt('0 0 29 2 *', Date.UTC(2025, 0, 1, 0, 0, 0), 'UTC')).toBe(
      Date.UTC(2028, 1, 29, 0, 0, 0),
    )
    expect(computeNextCronRunAt('0 0 29 2 *', Date.UTC(2024, 1, 29, 0, 0, 0), 'UTC')).toBe(
      Date.UTC(2028, 1, 29, 0, 0, 0),
    )

    // 4. DST fall-back repeated hour deduplication (America/New_York 2026-11-01 02:00 EDT -> 01:00 EST)
    const beforeFallBack = Date.UTC(2026, 10, 1, 5, 0, 0) // 2026-11-01 01:00 EDT (UTC-4)
    const first0130 = computeNextCronRunAt('30 1 * * *', beforeFallBack, 'America/New_York')
    expect(first0130).toBe(Date.UTC(2026, 10, 1, 5, 30, 0)) // First occurrence: 01:30 EDT

    // Strictly after 01:30 EDT MUST skip duplicate 01:30 EST (06:30Z) and advance to Nov 2 01:30 EST!
    const afterFirst0130 = computeNextCronRunAt('30 1 * * *', first0130, 'America/New_York')
    expect(afterFirst0130).toBe(Date.UTC(2026, 10, 2, 6, 30, 0)) // 2026-11-02 01:30 EST (UTC-5)

    // 6-field expression also deduplicates DST fall-back repeated hour
    const firstSixSec = computeNextCronRunAt('0 30 1 * * *', beforeFallBack, 'America/New_York')
    expect(firstSixSec).toBe(Date.UTC(2026, 10, 1, 5, 30, 0))
    expect(computeNextCronRunAt('0 30 1 * * *', firstSixSec, 'America/New_York')).toBe(
      Date.UTC(2026, 10, 2, 6, 30, 0),
    )

    // 30-minute DST fall-back timezone (Australia/Lord_Howe 2026-04-05 02:00 UTC+11 -> 01:30 UTC+10:30)
    const beforeLordHowe = Date.UTC(2026, 3, 4, 14, 30, 0) // 2026-04-05 01:30 LHDT
    const firstLh = computeNextCronRunAt('45 1 * * *', beforeLordHowe, 'Australia/Lord_Howe')
    expect(firstLh).toBe(Date.UTC(2026, 3, 4, 14, 45, 0)) // First 01:45 LHDT
    expect(computeNextCronRunAt('45 1 * * *', firstLh, 'Australia/Lord_Howe')).toBe(
      Date.UTC(2026, 3, 5, 15, 15, 0), // 2026-04-06 01:45 LHST (skips duplicate 2026-04-05 15:15Z!)
    )
  })

  it('C28: auto-resumes cron/once missing-handler jobs on registerHandler without disturbing manual pauses, and supports /remind list & cancel', async () => {
    let nowMs = BASE_FIXED_EPOCH_MS
    const { ctx, bot } = await createSchedulerHarness({
      schedulerOptions: { now: () => nowMs },
    })

    // 1. Auto-resume paused missing-handler CRON + ONCE jobs while preserving manual pause & other missing handler
    const missingCron = await ctx.scheduler.schedulePersistent({
      name: 'missing-cron',
      scheduleType: ScheduleType.CRON,
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      handlerKey: 'late:plugin',
    })
    const otherMissing = await ctx.scheduler.schedulePersistent({
      name: 'other-missing-once',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + FIVE_MINUTES_MS,
      handlerKey: 'still:absent',
    })
    const manuallyPaused = await ctx.scheduler.schedulePersistent({
      name: 'manual-pause-once',
      scheduleType: ScheduleType.ONCE,
      runAt: nowMs + TEN_MINUTES_MS,
      handlerKey: 'late:plugin',
    })
    expect(await ctx.scheduler.pause(manuallyPaused.id)).toBe(true)

    nowMs = Math.max(missingCron.nextRunAt ?? nowMs, nowMs + FIVE_MINUTES_MS)
    const pauseReport = await ctx.scheduler.pollAndExecuteDueJobs()
    expect(pauseReport.pausedCount).toBe(2)
    expect((await ctx.scheduler.getJob(missingCron.id))?.status).toBe(JobStatus.PAUSED)
    expect((await ctx.scheduler.getJob(otherMissing.id))?.status).toBe(JobStatus.PAUSED)

    // Advance 10 minutes before plugin comes online and registers 'late:plugin'
    nowMs += TEN_MINUTES_MS
    let lateCronRuns = 0
    ctx.scheduler.registerHandler('late:plugin', () => {
      lateCronRuns += 1
    })

    const resumedCron = await ctx.scheduler.getJob(missingCron.id)
    expect(resumedCron?.status).toBe(JobStatus.ACTIVE)
    expect(resumedCron?.lastError).toBeNull()
    expect(resumedCron?.nextRunAt).toBeGreaterThan(nowMs)
    // Manually paused job and unrelated missing-handler job MUST stay paused
    expect((await ctx.scheduler.getJob(manuallyPaused.id))?.status).toBe(JobStatus.PAUSED)
    expect((await ctx.scheduler.getJob(otherMissing.id))?.status).toBe(JobStatus.PAUSED)

    nowMs = resumedCron?.nextRunAt ?? nowMs + FIVE_MINUTES_MS
    await ctx.scheduler.pollAndExecuteDueJobs()
    expect(lateCronRuns).toBe(1)

    // 2. /remind list and /remind cancel <jobId> with creator-or-admin authorization
    const memberA = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'u-rem-a',
      displayName: 'Alice',
    })
    const memberB = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'u-rem-b',
      displayName: 'Bob',
    })
    const adminAcc = await ctx.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'u-rem-admin',
      displayName: 'Admin',
    })
    await ctx.identity.setUserLevel(adminAcc.id, ADMIN_RANK)

    await ctx.runtime.dispatchInbound(
      makeChatEvent({ userId: 'u-rem-a', channelId: 'grp-r1', text: '/remind 10m Alice standup' }),
    )
    await ctx.runtime.dispatchInbound(
      makeChatEvent({ userId: 'u-rem-b', channelId: 'grp-r1', text: '/remind 20m Bob review' }),
    )

    const allJobs = (await ctx.scheduler.listJobs()).items
    const aliceJob = allJobs.find((j) => j.name.includes('Alice standup'))
    const bobJob = allJobs.find((j) => j.name.includes('Bob review'))
    expect(aliceJob).toBeDefined()
    expect(bobJob).toBeDefined()
    expect(memberA.id).not.toBe(memberB.id)

    // Alice lists her own reminders: sees Alice's, NOT Bob's
    bot.sent.length = 0
    await ctx.runtime.dispatchInbound(
      makeChatEvent({ userId: 'u-rem-a', channelId: 'grp-r1', text: '/remind list' }),
    )
    expect(bot.sent[0]?.text).toContain(aliceJob?.id ?? '')
    expect(bot.sent[0]?.text).not.toContain(bobJob?.id ?? '')

    // Bob cannot cancel Alice's reminder -> PERM_DENIED, job remains ACTIVE
    bot.sent.length = 0
    await ctx.runtime.dispatchInbound(
      makeChatEvent({
        userId: 'u-rem-b',
        channelId: 'grp-r1',
        text: `/remind cancel ${aliceJob?.id ?? ''}`,
      }),
    )
    expect(bot.sent[0]?.text).toContain('无权取消')
    expect((await ctx.scheduler.getJob(aliceJob?.id ?? ''))?.status).toBe(JobStatus.ACTIVE)

    // Alice cancels her own reminder -> CANCELLED
    bot.sent.length = 0
    await ctx.runtime.dispatchInbound(
      makeChatEvent({
        userId: 'u-rem-a',
        channelId: 'grp-r1',
        text: `/remind cancel ${aliceJob?.id ?? ''}`,
      }),
    )
    expect(bot.sent[0]?.text).toContain('已取消提醒')
    expect((await ctx.scheduler.getJob(aliceJob?.id ?? ''))?.status).toBe(JobStatus.CANCELLED)

    // Admin lists channel reminders (sees Bob's) and cancels Bob's reminder -> CANCELLED
    bot.sent.length = 0
    await ctx.runtime.dispatchInbound(
      makeChatEvent({ userId: 'u-rem-admin', channelId: 'grp-r1', text: '/remind list' }),
    )
    expect(bot.sent[0]?.text).toContain(bobJob?.id ?? '')

    bot.sent.length = 0
    await ctx.runtime.dispatchInbound(
      makeChatEvent({
        userId: 'u-rem-admin',
        channelId: 'grp-r1',
        text: `/remind cancel ${bobJob?.id ?? ''}`,
      }),
    )
    expect(bot.sent[0]?.text).toContain('已取消提醒')
    expect((await ctx.scheduler.getJob(bobJob?.id ?? ''))?.status).toBe(JobStatus.CANCELLED)

    // Cannot cancel a non-reminder system job via /remind cancel (returns JOB_NOT_FOUND)
    const cancelNonReminder = await ctx.commands.invokeProgrammatic({
      commandName: 'remind cancel',
      rawArgs: { jobId: missingCron.id },
      target: { platform: 'onebot', botId: 'bot-1', channelId: 'grp-r1', isDirect: false },
      principal: {
        ...createMemberPrincipal(adminAcc.id),
        level: ADMIN_RANK,
        levelId: 'admin',
      },
      source: InvocationSource.TOOL,
    })
    expect(cancelNonReminder.ok).toBe(false)
    expect(cancelNonReminder.errorCode).toBe(SchedulerErrorCode.JOB_NOT_FOUND)
    expect((await ctx.scheduler.getJob(missingCron.id))?.status).toBe(JobStatus.ACTIVE)
  })

  it('R02: marks policy-cancelled reminders failed without retrying once jobs and advances cron jobs', async () => {
    let nowMs = BASE_FIXED_EPOCH_MS
    const { ctx } = await createSchedulerHarness({
      schedulerOptions: {
        now: () => nowMs,
        retryBaseDelayMs: BACKOFF_BASE_MS,
        retryMaxBackoffMs: BACKOFF_MAX_MS,
      },
    })
    const target: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'grp-policy',
      guildId: 'g-1',
      isDirect: false,
    }
    const sendSpy = vi.spyOn(ctx.runtime, 'send').mockResolvedValue({
      messageIds: [],
      cancelled: true,
      reason: REMINDER_CANCEL_REASON,
    })

    try {
      const onceReminder = await ctx.scheduler.schedulePersistent({
        name: 'blocked-once-reminder',
        scheduleType: ScheduleType.ONCE,
        runAt: nowMs + ONE_SECOND_MS,
        target,
        handlerKey: REMINDER_HANDLER_KEY,
        payload: { content: 'secret reminder' },
        maxRetries: DEFAULT_TEST_MAX_RETRIES,
      })
      const cronReminder = await ctx.scheduler.schedulePersistent({
        name: 'blocked-cron-reminder',
        scheduleType: ScheduleType.CRON,
        cronExpr: '*/5 * * * *',
        timezone: 'UTC',
        target,
        handlerKey: REMINDER_HANDLER_KEY,
        payload: { content: 'recurring blocked reminder' },
        maxRetries: DEFAULT_TEST_MAX_RETRIES,
      })

      nowMs = Math.max(nowMs + ONE_SECOND_MS, cronReminder.nextRunAt ?? nowMs)
      const report = await ctx.scheduler.pollAndExecuteDueJobs()

      expect(sendSpy).toHaveBeenCalledTimes(2)
      expect(report.failedCount).toBe(2)
      expect(report.succeededCount).toBe(0)

      const onceState = await ctx.scheduler.getJob(onceReminder.id)
      expect(onceState?.status).toBe(JobStatus.FAILED)
      expect(onceState?.retryCount).toBe(0)
      expect(onceState?.lastError).toContain(REMINDER_CANCEL_REASON)

      const cronState = await ctx.scheduler.getJob(cronReminder.id)
      expect(cronState?.status).toBe(JobStatus.ACTIVE)
      expect(cronState?.retryCount).toBe(0)
      expect(cronState?.nextRunAt).toBeGreaterThan(nowMs)
      expect(cronState?.lastError).toContain(REMINDER_CANCEL_REASON)
    } finally {
      sendSpy.mockRestore()
    }
  })

  it('R07: self-releases completed after() abort listeners and still cancels pending or async callbacks on dispose', async () => {
    const { ctx } = await createSchedulerHarness()
    const schedulerInternal = ctx.scheduler as unknown as {
      readonly serviceAbortController: AbortController
    }
    const abortSignal = schedulerInternal.serviceAbortController.signal
    const originalAdd = abortSignal.addEventListener.bind(abortSignal)
    const originalRemove = abortSignal.removeEventListener.bind(abortSignal)
    let activeAbortListeners = 0

    const addSpy = vi
      .spyOn(abortSignal, 'addEventListener')
      .mockImplementation((type, listener, options) => {
        if (type === 'abort') activeAbortListeners += 1
        return originalAdd(type, listener, options)
      })
    const removeSpy = vi
      .spyOn(abortSignal, 'removeEventListener')
      .mockImplementation((type, listener, options) => {
        if (type === 'abort') activeAbortListeners -= 1
        return originalRemove(type, listener, options)
      })

    try {
      let completedCount = 0
      const pendingDisposers: (() => void)[] = []
      for (let idx = 0; idx < AFTER_LEAK_CHECK_COUNT; idx += 1) {
        pendingDisposers.push(
          ctx.scheduler.after(0, async () => {
            completedCount += 1
            if (idx === 0) {
              throw new Error('intentional async after failure')
            }
          }),
        )
      }
      await new Promise((resolve) => setTimeout(resolve, AFTER_SETTLE_WAIT_MS))
      expect(completedCount).toBe(AFTER_LEAK_CHECK_COUNT)
      expect(activeAbortListeners).toBe(0)

      // Calling returned disposers after self-release is safely idempotent
      for (const dispose of pendingDisposers) {
        dispose()
      }
      expect(activeAbortListeners).toBe(0)

      // Early manual dispose cancels pending timer and cleans up listener
      let hasCancelledPendingRun = false
      const cancelPending = ctx.scheduler.after(AFTER_CANCEL_DELAY_MS, () => {
        hasCancelledPendingRun = true
      })
      expect(activeAbortListeners).toBe(1)
      cancelPending()
      expect(activeAbortListeners).toBe(0)

      // Early manual dispose while async callback is in flight aborts its signal
      let isInFlightAborted = false
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      const cancelInFlight = ctx.scheduler.after(0, async (signal) => {
        markStarted()
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              isInFlightAborted = true
              resolve()
            },
            { once: true },
          )
        })
      })
      await started
      cancelInFlight()
      await new Promise((resolve) => setTimeout(resolve, AFTER_SETTLE_WAIT_MS))
      expect(hasCancelledPendingRun).toBe(false)
      expect(isInFlightAborted).toBe(true)
      expect(activeAbortListeners).toBe(0)
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })
})
