import { type DatabaseService, ScheduledJobStatus, ScheduleType } from '@elysia-ai/database'
import {
  type Awaitable,
  type ConfigService,
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  KernelErrorCode,
  type RuntimeConfig,
  Service,
  SessionUserError,
} from '@elysia-ai/kernel'
import { type Element, h } from '@elysia-ai/protocol'
import { z } from 'zod'
import { parseDurationMs } from '../commands/args.ts'
import {
  type CommandInvocationContext,
  type CommandService,
  InvocationSource,
  ToolRiskLevel,
} from '../commands/service.ts'
import { getScopedPluginId } from '../filters/service.ts'
import type { I18nService } from '../i18n/service.ts'
import { DefaultTier, PermissionErrorCode, type PermissionService } from '../permissions/service.ts'
import type { RuntimeService } from '../runtime/service.ts'
import {
  assertValidTimezone,
  computeMinimumCronIntervalMs,
  computeNextCronRunAt,
  createSchedulerError,
  type ParsedCronExpression,
  parseCronExpression,
  SchedulerErrorCode,
} from './cron.ts'
import {
  computeRetryBackoffMs,
  type InsertJobWithQuotaResult,
  type InsertScheduledJobParams,
  JobStatus,
  type ListScheduledJobsQuery,
  MisfirePolicy,
  type PersistedJobEnvelope,
  type PersistentJobInput,
  parsePersistedJobEnvelope,
  type ScheduledJobPage,
  type ScheduledJobRecord,
  ScheduledJobStore,
  type SchedulerRecoveryReport,
} from './store.ts'

const SCHEDULER_SERVICE_KEY = 'scheduler' as const
const COMMANDS_SERVICE_KEY = 'commands' as const
const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const RUNTIME_SERVICE_KEY = 'runtime' as const
const I18N_SERVICE_KEY = 'i18n' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const SCHEDULER_LOGGER_SCOPE = 'scheduler'
const SCHEDULER_EFFECT_LABEL = 'scheduler:lifecycle'
const AFTER_EFFECT_LABEL = 'scheduler.after'
const SHUTDOWN_GRACE_EXPIRED_LABEL = 'shutdown_grace_expired'
const UNKNOWN_PLUGIN_ID = 'unknown'
const DEFAULT_TIMEZONE = 'Asia/Shanghai'
const DEFAULT_TICK_INTERVAL_MS = 1_000
const MIN_TICK_INTERVAL_MS = 50
const DEFAULT_BATCH_SIZE = 20
const DEFAULT_LEASE_TIMEOUT_MS = 300_000
const DEFAULT_JOB_TIMEOUT_MS = 60_000
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_MAX_REMINDERS_PER_USER = 20
const DEFAULT_MIN_REMINDER_CRON_INTERVAL_MS = 300_000
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000
const MAX_NODE_TIMEOUT_MS = 2_147_483_647
const MAX_REMINDER_CONTENT_LENGTH = 500
const MAX_REMINDER_JOB_NAME_PREVIEW_CHARS = 40
const MAX_REMINDER_DELAY_SECONDS = 31_536_000
const MS_PER_SECOND = 1_000
const MS_PER_MINUTE = 60_000
const CRON_FIELD_COUNT_STANDARD = 5
const CRON_FIELD_COUNT_WITH_SECONDS = 6
const MIN_NON_EMPTY_LENGTH = 1
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_STATUS_GATEWAY_TIMEOUT = 504
const REMINDER_SEND_CANCELLED_CODE = 'RUNTIME_SCHEDULER_REMINDER_CANCELLED' as const
const UNKNOWN_CANCEL_REASON = 'unknown'
const WHITESPACE_SPLIT_PATTERN = /\s+/

/** Built-in persistent handler key registered by `ctx.scheduler` for channel reminders. */
export const REMINDER_HANDLER_KEY = 'core:reminder' as const

/** Canonical command name registered on `ctx.commands` for creating persistent reminders. */
export const REMIND_COMMAND_NAME = 'remind' as const

/** Canonical command name registered on `ctx.commands` for listing active reminders. */
export const REMIND_LIST_COMMAND_NAME = 'remind list' as const

/** Canonical command name registered on `ctx.commands` for cancelling a reminder by ID. */
export const REMIND_CANCEL_COMMAND_NAME = 'remind cancel' as const

/** Canonical Agent tool name exposed for the `/remind` command (`exposeAsTool: true`). */
export const REMINDER_TOOL_NAME = 'scheduler.create_reminder' as const

/** Semantic permission capability required to create, list, and cancel own persistent reminders. */
export const REMINDER_CREATE_CAPABILITY = 'scheduler:reminder.create' as const

/** Semantic admin capability permitting inspection and cancellation of other users' reminders. */
export const REMINDER_MANAGE_CAPABILITY = 'scheduler:reminder.manage' as const

const SCHEDULER_I18N_ZH: Readonly<Record<string, unknown>> = Object.freeze({
  runtime: {
    scheduler: {
      invalidSchedule: '提醒时间格式无效：{detail}',
      cronTooFrequent: '周期提醒的最小触发间隔不能小于 {minMinutes} 分钟。',
      quotaExceeded: '您的活跃提醒数量已达上限（最多 {limit} 条），请先取消部分旧提醒。',
      reminderCreated: '已设置提醒（ID: {jobId}），将于 {nextRunIso} 提醒：{content}',
      reminderListEmpty: '当前没有活跃的提醒任务。',
      reminderListHeader: '当前活跃提醒列表：',
      reminderCancelled: '已取消提醒（ID: {jobId}）。',
      reminderNotFound: '未找到提醒任务（ID: {jobId}）。',
      reminderCancelForbidden: '无权取消其他用户创建的提醒任务。',
      reminderAlreadyInactive: '提醒任务（ID: {jobId}）已结束或已取消。',
    },
  },
})

const SCHEDULER_I18N_EN: Readonly<Record<string, unknown>> = Object.freeze({
  runtime: {
    scheduler: {
      invalidSchedule: 'Invalid reminder schedule: {detail}',
      cronTooFrequent: 'Recurring reminder interval must be at least {minMinutes} minutes.',
      quotaExceeded: 'Active reminder limit reached (max {limit}). Cancel old reminders first.',
      reminderCreated: 'Reminder scheduled (ID: {jobId}) for {nextRunIso}: {content}',
      reminderListEmpty: 'There are no active reminders.',
      reminderListHeader: 'Active reminders:',
      reminderCancelled: 'Cancelled reminder (ID: {jobId}).',
      reminderNotFound: 'Reminder not found (ID: {jobId}).',
      reminderCancelForbidden: 'You do not have permission to cancel another user’s reminder.',
      reminderAlreadyInactive: 'Reminder (ID: {jobId}) is already finished or cancelled.',
    },
  },
})

/**
 * Zod v4 argument schema shared by the `/remind` chat command and the
 * `scheduler.create_reminder` Agent tool (`exposeAsTool: true`).
 */
export const CreateReminderArgsSchema = z.object({
  when: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .optional()
    .describe('Human delay (e.g. "10m", "1h30m"), ISO-8601 timestamp, or 5-field cron expression')
    .meta({ positional: 0 }),
  content: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .max(MAX_REMINDER_CONTENT_LENGTH)
    .describe('Reminder message text to send when triggered (max 500 characters)')
    .meta({ positional: 1, rest: true }),
  scheduleType: z
    .enum([ScheduleType.ONCE, ScheduleType.CRON])
    .optional()
    .describe('Schedule cadence: "once" (default) or "cron" for recurring reminders'),
  delaySeconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_REMINDER_DELAY_SECONDS)
    .optional()
    .describe('Relative delay in whole seconds for one-shot reminders'),
  runAtIso: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .optional()
    .describe('Absolute ISO-8601 trigger timestamp for one-shot reminders'),
  cronExpr: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .optional()
    .describe('5-field Cron expression for recurring reminders (minimum interval 5 minutes)'),
  timezone: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .optional()
    .describe('Optional IANA timezone identifier (defaults to scheduler timezone)'),
  mentionCreator: z
    .boolean()
    .default(false)
    .describe('Whether to @-mention the reminder creator upon delivery')
    .meta({ short: 'm' }),
})

/** Validated input shape for the `/remind` command and `scheduler.create_reminder` tool. */
export type CreateReminderArgs = z.infer<typeof CreateReminderArgsSchema>

/** Zod v4 argument schema for `/remind list`. */
export const ListRemindersArgsSchema = z.object({
  all: z
    .boolean()
    .default(false)
    .describe('Admin-only flag to list active reminders across all channels')
    .meta({ short: 'a' }),
})

/** Validated input shape for `/remind list`. */
export type ListRemindersArgs = z.infer<typeof ListRemindersArgsSchema>

/** Zod v4 argument schema for `/remind cancel <jobId>`. */
export const CancelReminderArgsSchema = z.object({
  jobId: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .describe('Target reminder job ID to cancel')
    .meta({ positional: 0 }),
})

/** Validated input shape for `/remind cancel <jobId>`. */
export type CancelReminderArgs = z.infer<typeof CancelReminderArgsSchema>

/** Re-exported schedule cadence, status, policy, cron, and store types. */
export {
  assertValidTimezone,
  computeMinimumCronIntervalMs,
  computeNextCronRunAt,
  computeRetryBackoffMs,
  type InsertJobWithQuotaResult,
  JobStatus,
  type ListScheduledJobsQuery,
  MisfirePolicy,
  type ParsedCronExpression,
  type PersistedJobEnvelope,
  type PersistentJobInput,
  parseCronExpression,
  parsePersistedJobEnvelope,
  type ScheduledJobPage,
  type ScheduledJobRecord,
  ScheduledJobStatus,
  ScheduledJobStore,
  SchedulerErrorCode,
  type SchedulerRecoveryReport,
  ScheduleType,
}

/** Handler invoked when a persistent job executes. */
export type PersistentJobHandler = (context: {
  readonly job: ScheduledJobRecord
  readonly signal: AbortSignal
}) => Awaitable<void>

/** Options accepted by {@link SchedulerService.cron}. */
export interface InMemoryCronOptions {
  readonly timezone?: string
  readonly name?: string
}

/** Summary report returned by {@link SchedulerService.pollAndExecuteDueJobs}. */
export interface PollDueJobsReport {
  readonly scannedCount: number
  readonly claimedCount: number
  readonly succeededCount: number
  readonly failedCount: number
  readonly pausedCount: number
  readonly skippedCasCount: number
}

/** Optional overrides accepted by {@link SchedulerServiceImpl}. */
export interface SchedulerServiceOptions {
  readonly defaultTimezone?: string
  readonly tickIntervalMs?: number
  readonly batchSize?: number
  readonly leaseTimeoutMs?: number
  readonly jobTimeoutMs?: number
  readonly defaultMisfirePolicy?: MisfirePolicy
  readonly maxRetries?: number
  readonly retryBaseDelayMs?: number
  readonly retryMaxBackoffMs?: number
  readonly retryJitterRatio?: number
  readonly maxRemindersPerUser?: number
  readonly minReminderCronIntervalMs?: number
  readonly shutdownGraceMs?: number
  readonly isPollingEnabled?: boolean
  readonly now?: () => number
  readonly random?: () => number
}

/** Authoritative contract for the `ctx.scheduler` L2 persistent CAS scheduling service. */
export interface SchedulerService extends Service {
  /** Result of the startup crash/misfire recovery scan, or `null` before init. */
  readonly lastRecoveryReport: SchedulerRecoveryReport | null
  /** Schedule a lightweight in-memory one-shot timer bound to caller `ctx.effect`. */
  after(delayMs: number, fn: (signal: AbortSignal) => Awaitable<void>): Disposable
  /** Schedule a lightweight in-memory 5-field Cron job bound to caller `ctx.effect`. */
  cron(
    cronExpr: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    options?: InMemoryCronOptions,
  ): Disposable
  /** Register a persistent job execution handler bound to caller `ctx.effect`. */
  registerHandler(handlerKey: string, handler: PersistentJobHandler): Disposable
  /** Persist a durable Cron or one-shot job in `scheduled_jobs` (sole writer). */
  schedulePersistent(input: PersistentJobInput): Promise<ScheduledJobRecord>
  /** Fetch a single persisted job by ID, or `null` if absent. */
  getJob(jobId: string): Promise<ScheduledJobRecord | null>
  /** Cancel a persisted job by ID and abort it if running locally. */
  cancel(jobId: string): Promise<boolean>
  /** Pause an active persisted job by ID. */
  pause(jobId: string): Promise<boolean>
  /** Resume a paused persisted job by ID and refresh its `nextRunAt`. */
  resume(jobId: string): Promise<boolean>
  /** Query persisted jobs with optional filtering and cursor pagination. */
  listJobs(query?: ListScheduledJobsQuery): Promise<ScheduledJobPage>
  /** Scan due persistent jobs, atomically claim via CAS, and execute handlers. */
  pollAndExecuteDueJobs(): Promise<PollDueJobsReport>
  /** Manually run the two-phase crash/misfire recovery scanner. */
  recoverStaleJobs(): Promise<SchedulerRecoveryReport>
}

interface SchedulerDependencyServices {
  readonly config: ConfigService
  readonly db: DatabaseService
}

interface SchedulerRuntimeConfigSection {
  readonly tickIntervalMs?: number
  readonly defaultTimezone?: string
  readonly defaultMisfirePolicy?: MisfirePolicy
  readonly maxRetries?: number
  readonly jobTimeoutMs?: number
  readonly maxRemindersPerUser?: number
  readonly leaseTimeoutMs?: number
  readonly batchSize?: number
}

interface ExtendedSchedulerRuntimeConfig extends RuntimeConfig {
  readonly scheduler?: SchedulerRuntimeConfigSection
}

interface EffectiveSchedulerSettings {
  readonly defaultTimezone: string
  readonly tickIntervalMs: number
  readonly batchSize: number
  readonly leaseTimeoutMs: number
  readonly jobTimeoutMs: number
  readonly defaultMisfirePolicy: MisfirePolicy
  readonly maxRetries: number
  readonly maxRemindersPerUser: number
  readonly minReminderCronIntervalMs: number
  readonly shutdownGraceMs: number
}

type ResolvedReminderSchedule =
  | { readonly scheduleType: typeof ScheduleType.CRON; readonly cronExpr: string }
  | { readonly scheduleType: typeof ScheduleType.ONCE; readonly runAt: number }

type ClaimedJobOutcome =
  | 'succeeded'
  | 'failed'
  | 'paused'
  | 'aborted_on_shutdown'
  | 'cancelled_mid_flight'

const EMPTY_POLL_REPORT: PollDueJobsReport = Object.freeze({
  scannedCount: 0,
  claimedCount: 0,
  succeededCount: 0,
  failedCount: 0,
  pausedCount: 0,
  skippedCasCount: 0,
})

function isInactiveEffectError(error: unknown): boolean {
  return error instanceof ElysiaError && error.code === KernelErrorCode.INACTIVE_EFFECT
}

function derivePluginIdFromContext(ctx: Context): string {
  const scopedPluginId = getScopedPluginId(ctx)
  if (scopedPluginId !== undefined && scopedPluginId.length > 0) return scopedPluginId
  const fiberName = ctx.fiber?.name
  return typeof fiberName === 'string' && fiberName.trim().length > 0
    ? fiberName
    : UNKNOWN_PLUGIN_ID
}

function resolveReminderCreatorKey(principal: {
  readonly userId: string | null
  readonly platform: string
  readonly platformUid: string
}): string {
  return principal.userId ?? `${principal.platform}:${principal.platformUid}`
}

function formatReminderSummaryLine(
  job: ScheduledJobRecord,
  envelope: PersistedJobEnvelope,
): string {
  const nextRunIso = job.nextRunAt !== null ? new Date(job.nextRunAt).toISOString() : '-'
  const content = typeof envelope.data.content === 'string' ? envelope.data.content : job.name
  return `- ${job.id} [${job.status}] ${nextRunIso}: ${content}`
}

function createReminderUserError(
  code: SchedulerErrorCode,
  message: string,
  userMessageKey: string,
  userMessageParams: Readonly<Record<string, unknown>>,
  httpStatus = HTTP_STATUS_BAD_REQUEST,
): SessionUserError {
  return new SessionUserError({
    code,
    domain: ErrorDomain.RUNTIME,
    message,
    userMessageKey,
    userMessageParams,
    httpStatus,
  })
}

function waitForPromisesWithGrace(
  promises: readonly Promise<unknown>[],
  graceMs: number,
): Promise<void> {
  if (promises.length === 0) return Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const gracePromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, graceMs))
    timer.unref?.()
  })
  return Promise.race([Promise.allSettled(promises).then(() => undefined), gracePromise]).finally(
    () => {
      if (timer !== undefined) clearTimeout(timer)
    },
  )
}

function runHandlerWithTimeout(
  handler: PersistentJobHandler,
  job: ScheduledJobRecord,
  parentSignal: AbortSignal,
  graceExpiredSignal: AbortSignal,
  jobTimeoutMs: number,
): Promise<void> {
  const timeoutController = new AbortController()
  const combinedSignal = AbortSignal.any([parentSignal, timeoutController.signal])

  return new Promise<void>((resolve, reject) => {
    let isSettled = false
    const onGraceExpired = (): void => {
      finish(() => reject(new Error('Scheduler shutdown grace period expired')))
    }
    const finish = (callback: () => void): void => {
      if (isSettled) return
      isSettled = true
      clearTimeout(timer)
      graceExpiredSignal.removeEventListener('abort', onGraceExpired)
      callback()
    }

    const timer = setTimeout(() => {
      const timeoutError = createSchedulerError(
        SchedulerErrorCode.JOB_TIMEOUT,
        `Scheduled job "${job.name}" (${job.id}) timed out after ${String(jobTimeoutMs)}ms`,
        HTTP_STATUS_GATEWAY_TIMEOUT,
        { jobId: job.id, jobTimeoutMs },
        true,
      )
      timeoutController.abort(timeoutError)
      finish(() => reject(timeoutError))
    }, jobTimeoutMs)
    timer.unref?.()

    if (graceExpiredSignal.aborted) {
      onGraceExpired()
      return
    }
    graceExpiredSignal.addEventListener('abort', onGraceExpired, { once: true })

    void Promise.resolve()
      .then(() => handler({ job, signal: combinedSignal }))
      .then(
        () => finish(resolve),
        (error: unknown) => finish(() => reject(error)),
      )
  })
}

function buildReminderElements(envelope: PersistedJobEnvelope): readonly Element[] {
  const content = typeof envelope.data.content === 'string' ? envelope.data.content : ''
  const shouldMention = envelope.data.mentionCreator === true
  const creatorUid =
    typeof envelope.data.creatorPlatformUid === 'string'
      ? envelope.data.creatorPlatformUid.trim()
      : ''
  const creatorName =
    typeof envelope.data.creatorDisplayName === 'string'
      ? envelope.data.creatorDisplayName.trim()
      : undefined

  if (shouldMention && creatorUid.length > 0) {
    return [h.at(creatorUid, creatorName || undefined), h.text(` 提醒：${content}`)]
  }
  return [h.text(`提醒：${content}`)]
}

function parseWhenToken(rawWhen: string, nowMs: number): ResolvedReminderSchedule {
  const trimmed = rawWhen.trim()
  const durationMs = parseDurationMs(trimmed)
  if (durationMs !== null && durationMs > 0) {
    return { scheduleType: ScheduleType.ONCE, runAt: nowMs + durationMs }
  }
  const fields = trimmed.split(WHITESPACE_SPLIT_PATTERN).filter((part) => part.length > 0)
  if (
    fields.length === CRON_FIELD_COUNT_STANDARD ||
    fields.length === CRON_FIELD_COUNT_WITH_SECONDS
  ) {
    return { scheduleType: ScheduleType.CRON, cronExpr: trimmed }
  }
  const parsedEpoch = Date.parse(trimmed)
  if (Number.isFinite(parsedEpoch)) {
    return { scheduleType: ScheduleType.ONCE, runAt: parsedEpoch }
  }
  throw createReminderUserError(
    SchedulerErrorCode.INVALID_SCHEDULE,
    `Cannot parse reminder time "${trimmed}"`,
    'runtime.scheduler.invalidSchedule',
    { detail: trimmed },
  )
}

function assertScheduleTypeAllowed(
  requested: ScheduleType | undefined,
  expected: ScheduleType,
  fieldLabel: string,
): void {
  if (requested === undefined || requested === expected) return
  throw createReminderUserError(
    SchedulerErrorCode.INVALID_SCHEDULE,
    `${fieldLabel} cannot be combined with scheduleType="${requested}"`,
    'runtime.scheduler.invalidSchedule',
    { detail: `${fieldLabel} requires scheduleType="${expected}"` },
  )
}

function parseIsoTimestampOrThrow(runAtIso: string): number {
  const parsedEpoch = Date.parse(runAtIso)
  if (Number.isFinite(parsedEpoch)) return parsedEpoch
  throw createReminderUserError(
    SchedulerErrorCode.INVALID_SCHEDULE,
    `Invalid ISO-8601 timestamp "${runAtIso}"`,
    'runtime.scheduler.invalidSchedule',
    { detail: runAtIso },
  )
}

function resolveReminderSchedule(
  args: CreateReminderArgs,
  nowMs: number,
): ResolvedReminderSchedule {
  if (args.cronExpr !== undefined) {
    assertScheduleTypeAllowed(args.scheduleType, ScheduleType.CRON, 'cronExpr')
    return { scheduleType: ScheduleType.CRON, cronExpr: args.cronExpr }
  }
  if (args.delaySeconds !== undefined) {
    assertScheduleTypeAllowed(args.scheduleType, ScheduleType.ONCE, 'delaySeconds')
    return { scheduleType: ScheduleType.ONCE, runAt: nowMs + args.delaySeconds * MS_PER_SECOND }
  }
  if (args.runAtIso !== undefined) {
    assertScheduleTypeAllowed(args.scheduleType, ScheduleType.ONCE, 'runAtIso')
    return { scheduleType: ScheduleType.ONCE, runAt: parseIsoTimestampOrThrow(args.runAtIso) }
  }
  if (args.when !== undefined) {
    const parsed = parseWhenToken(args.when, nowMs)
    assertScheduleTypeAllowed(args.scheduleType, parsed.scheduleType, `when="${args.when}"`)
    return parsed
  }
  throw createReminderUserError(
    SchedulerErrorCode.INVALID_SCHEDULE,
    'Provide delaySeconds, runAtIso, cronExpr, or when',
    'runtime.scheduler.invalidSchedule',
    { detail: 'missing schedule time' },
  )
}

/**
 * Authoritative L2 persistent CAS scheduling service (`ctx.scheduler`) providing:
 * - `ctx.effect`-bound in-memory timers (`after` / `cron`);
 * - Sole-writer DB persistence over `scheduled_jobs` with atomic CAS locking;
 * - Exponential retry backoff, crash/misfire recovery (`skip` / `catch-up-once`);
 * - Built-in `/remind` command exposed as `scheduler.create_reminder` delivering via `ctx.runtime.send`.
 */
export class SchedulerServiceImpl extends Service implements SchedulerService {
  /** Authoritative Cordis service key mounted at `ctx.scheduler`. */
  static readonly provide = SCHEDULER_SERVICE_KEY
  /** Required peer services injected before `SchedulerServiceImpl` initializes. */
  static readonly inject = ['config', 'db'] as const

  private readonly serviceCtx: Context
  private readonly options: SchedulerServiceOptions
  private readonly handlers = new Map<string, PersistentJobHandler>()
  private readonly inFlightJobs = new Map<
    string,
    { readonly controller: AbortController; readonly done: Promise<void> }
  >()
  private readonly releasedOnShutdownJobIds = new Set<string>()
  private readonly pendingHandlerResumes = new Set<Promise<void>>()
  private readonly serviceAbortController = new AbortController()
  private readonly shutdownGraceExpiredController = new AbortController()
  private storeInstance: ScheduledJobStore | null = null
  private recoveryReport: SchedulerRecoveryReport | null = null
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private disposeRemindCommand: Disposable | null = null
  private disposeManageCapability: Disposable | null = null
  private disposeI18nDicts: Disposable | null = null
  private isStopping = false

  /**
   * Construct a {@link SchedulerServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context.
   * @param options - Optional clock, backoff, recovery, and polling overrides.
   */
  constructor(ctx: Context, options: SchedulerServiceOptions = {}) {
    super(ctx, SchedulerServiceImpl.provide)
    this.serviceCtx = ctx
    this.options = options
  }

  /** @inheritdoc */
  get lastRecoveryReport(): SchedulerRecoveryReport | null {
    return this.recoveryReport
  }

  /**
   * Initialize `ScheduledJobStore`, run startup crash/misfire recovery, register built-in
   * `'core:reminder'` handler and `/remind` command, and start the heartbeat polling loop.
   */
  async [Service.init](): Promise<void> {
    this.storeInstance = new ScheduledJobStore(this.getDeps().db)
    this.handlers.set(REMINDER_HANDLER_KEY, (context) => this.executeReminderJob(context))
    this.recoveryReport = await this.recoverStaleJobs()

    this.serviceCtx.effect(() => {
      this.tryAttachI18n()
      this.tryAttachManageCapability()
      this.tryAttachRemindCommand()
      const unsubService = this.serviceCtx.on(INTERNAL_SERVICE_EVENT, (serviceName) => {
        if (serviceName === COMMANDS_SERVICE_KEY) {
          this.tryAttachRemindCommand()
        } else if (serviceName === PERMISSIONS_SERVICE_KEY) {
          this.tryAttachManageCapability()
        } else if (serviceName === I18N_SERVICE_KEY) {
          this.tryAttachI18n()
        }
      })
      if (this.options.isPollingEnabled !== false) {
        this.scheduleNextHeartbeat()
      }

      return async () => {
        this.isStopping = true
        this.clearHeartbeatTimer()
        unsubService()
        this.disposePeerIntegrations()
        this.serviceAbortController.abort()
        await this.drainInFlightJobs()
        this.handlers.clear()
      }
    }, SCHEDULER_EFFECT_LABEL)
  }

  /** @inheritdoc */
  after(delayMs: number, fn: (signal: AbortSignal) => Awaitable<void>): Disposable {
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        `Invalid delayMs: ${String(delayMs)}; must be a finite non-negative number`,
        HTTP_STATUS_BAD_REQUEST,
        { delayMs },
      )
    }
    const callerCtx = this.ctx
    const clampedDelay = Math.min(Math.trunc(delayMs), MAX_NODE_TIMEOUT_MS)

    const disposeRef: { current: Disposable | null } = { current: null }
    let isDisposed = false
    const releaseEffect = (): void => {
      if (isDisposed) return
      isDisposed = true
      disposeRef.current?.()
    }

    disposeRef.current = callerCtx.effect(
      () => this.scheduleAfterEffect(fn, clampedDelay, releaseEffect),
      AFTER_EFFECT_LABEL,
    )

    return releaseEffect
  }

  private runAfterCallbackSafely(
    fn: (signal: AbortSignal) => Awaitable<void>,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return Promise.resolve()
      .then(() => fn(signal))
      .catch((error: unknown) => {
        this.serviceCtx
          .logger(SCHEDULER_LOGGER_SCOPE)
          .error({ err: error }, 'in-memory after() timer callback failed')
      })
  }

  private scheduleAfterEffect(
    fn: (signal: AbortSignal) => Awaitable<void>,
    clampedDelay: number,
    releaseEffect: () => void,
  ): () => void {
    const controller = new AbortController()
    const combinedSignal = AbortSignal.any([controller.signal, this.serviceAbortController.signal])
    let timer: ReturnType<typeof setTimeout> | null = null
    let isCleanedUp = false
    const onServiceAbort = (): void => {
      if (timer !== null) clearTimeout(timer)
    }

    const cleanup = (): void => {
      if (isCleanedUp) return
      isCleanedUp = true
      this.serviceAbortController.signal.removeEventListener('abort', onServiceAbort)
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      controller.abort()
    }

    if (!combinedSignal.aborted) {
      this.serviceAbortController.signal.addEventListener('abort', onServiceAbort, { once: true })
      timer = setTimeout(() => {
        timer = null
        // Release both the Fiber effect closure and service abort listener once execution settles.
        void this.runAfterCallbackSafely(fn, combinedSignal).finally(() => {
          if (!isCleanedUp) releaseEffect()
        })
      }, clampedDelay)
      timer.unref?.()
    }

    return cleanup
  }

  /** @inheritdoc */
  cron(
    cronExpr: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    options: InMemoryCronOptions = {},
  ): Disposable {
    const parsed = parseCronExpression(cronExpr)
    const timezone = options.timezone ?? this.readSettings().defaultTimezone
    assertValidTimezone(timezone)
    const callerCtx = this.ctx
    const label = options.name ?? parsed.source

    const disposeEffect = callerCtx.effect(() => {
      const controller = new AbortController()
      const combinedSignal = AbortSignal.any([
        controller.signal,
        this.serviceAbortController.signal,
      ])
      const timerRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
      const onServiceAbort = (): void => {
        if (timerRef.current !== null) clearTimeout(timerRef.current)
      }
      this.serviceAbortController.signal.addEventListener('abort', onServiceAbort, { once: true })
      this.scheduleNextCronTick(parsed, timezone, label, fn, combinedSignal, timerRef, this.now())

      return () => {
        this.serviceAbortController.signal.removeEventListener('abort', onServiceAbort)
        if (timerRef.current !== null) clearTimeout(timerRef.current)
        controller.abort()
      }
    }, `scheduler.cron(${label})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  registerHandler(handlerKey: string, handler: PersistentJobHandler): Disposable {
    const normalizedKey = handlerKey.trim()
    if (normalizedKey.length === 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        'Scheduler handlerKey must be a non-empty string',
        HTTP_STATUS_BAD_REQUEST,
      )
    }

    const callerCtx = this.ctx
    const disposeEffect = callerCtx.effect(() => {
      if (this.handlers.has(normalizedKey)) {
        throw createSchedulerError(
          SchedulerErrorCode.HANDLER_CONFLICT,
          `Persistent job handler "${normalizedKey}" is already registered`,
          HTTP_STATUS_CONFLICT,
          { handlerKey: normalizedKey },
        )
      }
      this.handlers.set(normalizedKey, handler)
      this.scheduleMissingHandlerResume(normalizedKey)
      return () => {
        if (this.handlers.get(normalizedKey) === handler) {
          this.handlers.delete(normalizedKey)
        }
      }
    }, `scheduler.registerHandler(${normalizedKey})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  async schedulePersistent(input: PersistentJobInput): Promise<ScheduledJobRecord> {
    const callerCtx = this.ctx
    const settings = this.readSettings()
    const nowMs = this.now()
    const timezone = input.timezone ?? settings.defaultTimezone
    const validated = this.validatePersistentSchedule(input, timezone, nowMs)
    const maxRetries =
      input.maxRetries !== undefined && Number.isFinite(input.maxRetries)
        ? Math.max(0, Math.trunc(input.maxRetries))
        : settings.maxRetries

    return this.getStore().insertJob({
      name: input.name.trim(),
      pluginId: derivePluginIdFromContext(callerCtx),
      scheduleType: input.scheduleType,
      cronExpr: validated.cronExpr,
      runAt: validated.runAt,
      timezone,
      target: input.target ?? null,
      envelope: {
        handlerKey: input.handlerKey.trim(),
        misfirePolicy: input.misfirePolicy ?? settings.defaultMisfirePolicy,
        maxRetries,
        createdByUserId: input.createdByUserId ?? null,
        data: input.payload ?? {},
      },
      nextRunAt: validated.nextRunAt,
      nowMs,
    })
  }

  /** @inheritdoc */
  async getJob(jobId: string): Promise<ScheduledJobRecord | null> {
    await this.flushPendingHandlerResumes()
    return this.getStore().getJobById(jobId)
  }

  /** @inheritdoc */
  async cancel(jobId: string): Promise<boolean> {
    await this.flushPendingHandlerResumes()
    const isCancelled = await this.getStore().cancelJob(jobId, this.now())
    if (isCancelled) {
      this.inFlightJobs.get(jobId)?.controller.abort()
    }
    return isCancelled
  }

  /** @inheritdoc */
  async pause(jobId: string): Promise<boolean> {
    await this.flushPendingHandlerResumes()
    return this.getStore().pauseJob(jobId, this.now())
  }

  /** @inheritdoc */
  async resume(jobId: string): Promise<boolean> {
    await this.flushPendingHandlerResumes()
    return this.getStore().resumeJob(jobId, this.now())
  }

  /** @inheritdoc */
  async listJobs(query: ListScheduledJobsQuery = {}): Promise<ScheduledJobPage> {
    await this.flushPendingHandlerResumes()
    return this.getStore().listJobs(query)
  }

  /** @inheritdoc */
  async recoverStaleJobs(): Promise<SchedulerRecoveryReport> {
    const settings = this.readSettings()
    const report = await this.getStore().recoverAfterRestart(
      this.now(),
      settings.leaseTimeoutMs,
      settings.defaultMisfirePolicy,
    )
    this.recoveryReport = report
    if (
      report.reclaimedRunningJobIds.length > 0 ||
      report.skippedCronJobIds.length > 0 ||
      report.skippedOnceJobIds.length > 0
    ) {
      this.serviceCtx.logger(SCHEDULER_LOGGER_SCOPE).info(
        {
          reclaimedCount: report.reclaimedRunningJobIds.length,
          skippedCronCount: report.skippedCronJobIds.length,
          skippedOnceCount: report.skippedOnceJobIds.length,
          catchUpCount: report.catchUpPendingJobIds.length,
        },
        'scheduler crash and misfire recovery completed',
      )
    }
    return report
  }

  /** @inheritdoc */
  async pollAndExecuteDueJobs(): Promise<PollDueJobsReport> {
    if (this.isStopping || this.serviceAbortController.signal.aborted) {
      return EMPTY_POLL_REPORT
    }
    await this.flushPendingHandlerResumes()
    const settings = this.readSettings()
    const nowMs = this.now()
    const reclaimedIds = await this.getStore().reclaimAndReconcileExpiredLeases(
      nowMs,
      settings.leaseTimeoutMs,
      settings.defaultMisfirePolicy,
    )
    if (reclaimedIds.length > 0) {
      this.serviceCtx
        .logger(SCHEDULER_LOGGER_SCOPE)
        .warn({ reclaimedIds }, 'reclaimed expired running job leases during poll')
    }
    const dueIds = await this.getStore().findDueJobIds(this.now(), settings.batchSize)
    if (dueIds.length === 0) return EMPTY_POLL_REPORT

    const outcomes = await Promise.all(dueIds.map((jobId) => this.claimAndRunDueJob(jobId)))
    return this.aggregatePollReport(dueIds.length, outcomes)
  }

  private async claimAndRunDueJob(jobId: string): Promise<ClaimedJobOutcome | 'skipped_cas'> {
    if (this.isStopping || this.serviceAbortController.signal.aborted) return 'skipped_cas'
    const claimed = await this.getStore().tryClaimDueJob(jobId, this.now())
    if (claimed === null) return 'skipped_cas'

    const jobController = new AbortController()
    const parentSignal = AbortSignal.any([this.serviceAbortController.signal, jobController.signal])
    let outcome: ClaimedJobOutcome = 'failed'

    const execution = this.executeClaimedJob(claimed, parentSignal).then((result) => {
      outcome = result
    })
    this.inFlightJobs.set(claimed.id, { controller: jobController, done: execution })
    try {
      await execution
    } finally {
      this.inFlightJobs.delete(claimed.id)
    }
    return outcome
  }

  private async executeClaimedJob(
    job: ScheduledJobRecord,
    parentSignal: AbortSignal,
  ): Promise<ClaimedJobOutcome> {
    const settings = this.readSettings()
    const envelope = parsePersistedJobEnvelope(
      job.payload,
      settings.defaultMisfirePolicy,
      settings.maxRetries,
    )
    const handler = this.handlers.get(envelope.handlerKey)
    if (handler === undefined) {
      this.serviceCtx
        .logger(SCHEDULER_LOGGER_SCOPE)
        .warn(
          { jobId: job.id, handlerKey: envelope.handlerKey },
          'handler missing for due job; pausing until registered',
        )
      await this.getStore().pauseMissingHandlerJob(job.id, envelope.handlerKey, this.now())
      return 'paused'
    }

    try {
      await runHandlerWithTimeout(
        handler,
        job,
        parentSignal,
        this.shutdownGraceExpiredController.signal,
        settings.jobTimeoutMs,
      )
      if (this.releasedOnShutdownJobIds.has(job.id)) return 'aborted_on_shutdown'
      const isCompleted = await this.getStore().completeJobSuccess(job, this.now())
      return isCompleted ? 'succeeded' : 'cancelled_mid_flight'
    } catch (error: unknown) {
      if (this.releasedOnShutdownJobIds.has(job.id)) return 'aborted_on_shutdown'
      if (this.isStopping && this.serviceAbortController.signal.aborted) {
        this.releasedOnShutdownJobIds.add(job.id)
        await this.releaseShutdownLeaseSafely(job.id, envelope.handlerKey)
        return 'aborted_on_shutdown'
      }
      const isRecorded = await this.handleClaimedJobFailure(job, envelope, error)
      return isRecorded ? 'failed' : 'cancelled_mid_flight'
    }
  }

  private async releaseShutdownLeaseSafely(jobId: string, handlerKey: string): Promise<void> {
    try {
      await this.getStore().releaseJobLeaseOnShutdown(jobId, this.now())
    } catch (releaseError: unknown) {
      this.serviceCtx
        .logger(SCHEDULER_LOGGER_SCOPE)
        .warn(
          { jobId, handlerKey, err: releaseError },
          'failed to release job lease during shutdown',
        )
    }
    this.serviceCtx
      .logger(SCHEDULER_LOGGER_SCOPE)
      .warn({ jobId, handlerKey }, 'job aborted during shutdown; lease released')
  }

  private async handleClaimedJobFailure(
    job: ScheduledJobRecord,
    envelope: PersistedJobEnvelope,
    error: unknown,
  ): Promise<boolean> {
    const errorMessage = error instanceof Error ? error.message : String(error)
    const isNonRetryable = error instanceof ElysiaError && !error.retryable
    const backoffDelayMs = isNonRetryable
      ? 0
      : computeRetryBackoffMs(job.retryCount, {
          baseDelayMs: this.options.retryBaseDelayMs,
          maxBackoffMs: this.options.retryMaxBackoffMs,
          jitterRatio: this.options.retryJitterRatio,
          random: this.options.random,
        })
    const failureOutcome = await this.getStore().recordJobFailure({
      job,
      errorMessage,
      failedAtMs: this.now(),
      maxRetries: isNonRetryable ? 0 : envelope.maxRetries,
      backoffDelayMs,
    })
    if (!failureOutcome.isUpdated) return false

    const logger = this.serviceCtx.logger(SCHEDULER_LOGGER_SCOPE)
    if (failureOutcome.disposition === 'retrying') {
      logger.warn(
        {
          jobId: job.id,
          handlerKey: envelope.handlerKey,
          retryCount: failureOutcome.retryCount,
          nextRunAt: failureOutcome.nextRunAt,
          err: error,
        },
        'scheduled job failed; backoff retry scheduled',
      )
      return true
    }
    logger.error(
      {
        jobId: job.id,
        handlerKey: envelope.handlerKey,
        disposition: failureOutcome.disposition,
        isNonRetryable,
        err: error,
      },
      isNonRetryable
        ? 'scheduled job failed with non-retryable error'
        : 'scheduled job exhausted retries',
    )
    return true
  }

  private aggregatePollReport(
    scannedCount: number,
    outcomes: readonly (ClaimedJobOutcome | 'skipped_cas')[],
  ): PollDueJobsReport {
    let claimedCount = 0
    let succeededCount = 0
    let failedCount = 0
    let pausedCount = 0
    let skippedCasCount = 0

    for (const outcome of outcomes) {
      switch (outcome) {
        case 'skipped_cas':
          skippedCasCount += 1
          break
        case 'succeeded':
          claimedCount += 1
          succeededCount += 1
          break
        case 'paused':
          claimedCount += 1
          pausedCount += 1
          break
        case 'failed':
          claimedCount += 1
          failedCount += 1
          break
        default:
          claimedCount += 1
          break
      }
    }

    return Object.freeze({
      scannedCount,
      claimedCount,
      succeededCount,
      failedCount,
      pausedCount,
      skippedCasCount,
    })
  }

  private async executeReminderJob(context: {
    readonly job: ScheduledJobRecord
    readonly signal: AbortSignal
  }): Promise<void> {
    const { job, signal } = context
    if (job.target === null) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        `Reminder job "${job.id}" has no valid ChannelTarget`,
        HTTP_STATUS_BAD_REQUEST,
        { jobId: job.id },
      )
    }
    const runtime = this.serviceCtx.get(RUNTIME_SERVICE_KEY, true) as RuntimeService | undefined
    if (runtime === undefined) {
      throw createSchedulerError(
        SchedulerErrorCode.RUNTIME_UNAVAILABLE,
        `RuntimeService unavailable while delivering reminder "${job.id}"`,
        HTTP_STATUS_SERVICE_UNAVAILABLE,
        { jobId: job.id },
        true,
      )
    }

    const envelope = parsePersistedJobEnvelope(job.payload)
    const elements = buildReminderElements(envelope)
    const sendOutcome = await runtime.send(job.target, elements, { signal })
    if (sendOutcome.cancelled) {
      const cancelReason = sendOutcome.reason ?? UNKNOWN_CANCEL_REASON
      throw new ElysiaError({
        code: REMINDER_SEND_CANCELLED_CODE,
        domain: ErrorDomain.RUNTIME,
        message: `Reminder job "${job.id}" delivery was cancelled: ${cancelReason}`,
        httpStatus: HTTP_STATUS_FORBIDDEN,
        retryable: false,
        details: { jobId: job.id, reason: cancelReason },
      })
    }
  }

  private tryAttachI18n(): void {
    if (this.isStopping) return
    const i18n = this.serviceCtx.get(I18N_SERVICE_KEY, true) as I18nService | undefined
    if (i18n === undefined) {
      this.disposeI18nDicts = null
      return
    }
    if (this.disposeI18nDicts !== null) return
    try {
      const disposeZh = i18n.define('zh-CN', SCHEDULER_I18N_ZH)
      const disposeEn = i18n.define('en', SCHEDULER_I18N_EN)
      this.disposeI18nDicts = () => {
        disposeEn()
        disposeZh()
      }
    } catch (error: unknown) {
      if (isInactiveEffectError(error)) return
      throw error
    }
  }

  private tryAttachManageCapability(): void {
    if (this.isStopping) return
    const permissions = this.serviceCtx.get(PERMISSIONS_SERVICE_KEY, true) as
      | PermissionService
      | undefined
    if (permissions === undefined) {
      this.disposeManageCapability = null
      return
    }
    if (this.disposeManageCapability !== null) return
    try {
      this.disposeManageCapability = permissions.registerCapability({
        id: REMINDER_MANAGE_CAPABILITY,
        description: 'Inspect and cancel reminders created by other users',
        defaultTier: DefaultTier.ADMIN,
      })
    } catch (error: unknown) {
      if (isInactiveEffectError(error)) return
      throw error
    }
  }

  private tryAttachRemindCommand(): void {
    if (this.isStopping) return
    const commands = this.serviceCtx.get(COMMANDS_SERVICE_KEY, true) as CommandService | undefined
    if (commands === undefined) {
      this.disposeRemindCommand = null
      return
    }
    if (this.disposeRemindCommand !== null) return
    const disposers: Disposable[] = []
    try {
      this.registerRemindCommandSuite(commands, disposers)
      this.disposeRemindCommand = () => {
        for (const dispose of disposers.reverse()) dispose()
      }
    } catch (error: unknown) {
      for (const dispose of disposers.reverse()) dispose()
      if (isInactiveEffectError(error)) return
      throw error
    }
  }

  private registerRemindCommandSuite(commands: CommandService, disposers: Disposable[]): void {
    disposers.push(
      commands.register({
        name: REMIND_COMMAND_NAME,
        aliases: ['提醒'],
        description: 'Create a persistent one-shot or recurring reminder for this channel',
        args: CreateReminderArgsSchema,
        requiredCapabilities: [REMINDER_CREATE_CAPABILITY],
        defaultTier: 'member',
        exposeAsTool: true,
        toolName: REMINDER_TOOL_NAME,
        toolDescription:
          'Schedule a persistent reminder delivered back to the current channel. Supports one-shot delaySeconds/runAtIso or recurring 5/6-field cronExpr (minimum 5-minute interval).',
        riskLevel: ToolRiskLevel.LOW,
        handler: (invocation) => this.handleRemindCommand(invocation),
      }),
      commands.register({
        name: REMIND_LIST_COMMAND_NAME,
        aliases: ['提醒 列表'],
        description: 'List active reminders owned by you (or in this channel for admins)',
        args: ListRemindersArgsSchema,
        requiredCapabilities: [REMINDER_CREATE_CAPABILITY],
        handler: (invocation) => this.handleRemindListCommand(invocation),
      }),
      commands.register({
        name: REMIND_CANCEL_COMMAND_NAME,
        aliases: ['提醒 取消'],
        description: 'Cancel an active reminder by job ID (creator or admin only)',
        args: CancelReminderArgsSchema,
        requiredCapabilities: [REMINDER_CREATE_CAPABILITY],
        handler: (invocation) => this.handleRemindCancelCommand(invocation),
      }),
    )
  }

  private disposePeerIntegrations(): void {
    this.disposeRemindCommand?.()
    this.disposeRemindCommand = null
    this.disposeManageCapability?.()
    this.disposeManageCapability = null
    this.disposeI18nDicts?.()
    this.disposeI18nDicts = null
  }

  private scheduleMissingHandlerResume(handlerKey: string): void {
    if (this.isStopping || this.serviceAbortController.signal.aborted) return
    const task = this.resumePausedJobsForHandler(handlerKey).finally(() => {
      this.pendingHandlerResumes.delete(task)
    })
    this.pendingHandlerResumes.add(task)
  }

  private async resumePausedJobsForHandler(handlerKey: string): Promise<void> {
    try {
      const resumedIds = await this.getStore().resumeJobsPausedForMissingHandler(
        handlerKey,
        this.now(),
      )
      if (resumedIds.length > 0) {
        this.serviceCtx
          .logger(SCHEDULER_LOGGER_SCOPE)
          .info({ handlerKey, resumedIds }, 'auto-resumed jobs paused for missing handler')
      }
    } catch (error: unknown) {
      if (!this.isStopping) {
        this.serviceCtx
          .logger(SCHEDULER_LOGGER_SCOPE)
          .error({ err: error, handlerKey }, 'failed to auto-resume missing-handler jobs')
      }
    }
  }

  private async flushPendingHandlerResumes(): Promise<void> {
    if (this.pendingHandlerResumes.size === 0) return
    await Promise.allSettled([...this.pendingHandlerResumes])
  }

  private async hasReminderManagePermission(
    invocation: CommandInvocationContext<unknown>,
  ): Promise<boolean> {
    const permissions = this.serviceCtx.get(PERMISSIONS_SERVICE_KEY, true) as
      | PermissionService
      | undefined
    if (permissions === undefined) return false
    return permissions.check(invocation.principal, REMINDER_MANAGE_CAPABILITY, {
      platform: invocation.target.platform,
      guildId: invocation.target.guildId ?? null,
      channelId: invocation.target.channelId,
    })
  }

  private async handleRemindListCommand(
    invocation: CommandInvocationContext<ListRemindersArgs>,
  ): Promise<string | Record<string, unknown>> {
    await this.flushPendingHandlerResumes()
    const callerKey = resolveReminderCreatorKey(invocation.principal)
    const isAdmin = await this.hasReminderManagePermission(invocation)
    const activeReminders = await this.getStore().listNonTerminalJobsByHandler(REMINDER_HANDLER_KEY)
    const visible = activeReminders
      .map((job) => ({ job, envelope: parsePersistedJobEnvelope(job.payload) }))
      .filter(({ job, envelope }) => {
        if (envelope.createdByUserId === callerKey) return true
        if (!isAdmin) return false
        if (invocation.args.all) return true
        return (
          job.target !== null &&
          job.target.platform === invocation.target.platform &&
          job.target.channelId === invocation.target.channelId
        )
      })

    if (invocation.source === InvocationSource.TOOL) {
      return {
        reminders: visible.map(({ job, envelope }) => ({
          jobId: job.id,
          status: job.status,
          scheduleType: job.scheduleType,
          nextRunAt: job.nextRunAt,
          content: typeof envelope.data.content === 'string' ? envelope.data.content : job.name,
          createdByUserId: envelope.createdByUserId,
        })),
      }
    }
    if (visible.length === 0) return invocation.t('runtime.scheduler.reminderListEmpty')
    const lines = visible.map(({ job, envelope }) => formatReminderSummaryLine(job, envelope))
    return `${invocation.t('runtime.scheduler.reminderListHeader')}\n${lines.join('\n')}`
  }

  private async handleRemindCancelCommand(
    invocation: CommandInvocationContext<CancelReminderArgs>,
  ): Promise<string | Record<string, unknown>> {
    const job = await this.getJob(invocation.args.jobId)
    const envelope = job !== null ? parsePersistedJobEnvelope(job.payload) : null
    if (job === null || envelope === null || envelope.handlerKey !== REMINDER_HANDLER_KEY) {
      throw createReminderUserError(
        SchedulerErrorCode.JOB_NOT_FOUND,
        `Reminder job "${invocation.args.jobId}" not found`,
        'runtime.scheduler.reminderNotFound',
        { jobId: invocation.args.jobId },
        HTTP_STATUS_NOT_FOUND,
      )
    }

    const callerKey = resolveReminderCreatorKey(invocation.principal)
    const isOwner = envelope.createdByUserId !== null && envelope.createdByUserId === callerKey
    if (!isOwner && !(await this.hasReminderManagePermission(invocation))) {
      throw new SessionUserError({
        code: PermissionErrorCode.DENIED,
        domain: ErrorDomain.PERM,
        message: `Caller "${callerKey}" cannot cancel reminder "${job.id}" owned by "${String(envelope.createdByUserId)}"`,
        userMessageKey: 'runtime.scheduler.reminderCancelForbidden',
        httpStatus: HTTP_STATUS_FORBIDDEN,
        details: { jobId: job.id },
      })
    }

    const isCancelled = await this.cancel(job.id)
    if (!isCancelled) {
      throw createReminderUserError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        `Reminder job "${job.id}" is already inactive`,
        'runtime.scheduler.reminderAlreadyInactive',
        { jobId: job.id },
      )
    }

    if (invocation.source === InvocationSource.TOOL) {
      return { cancelled: true, jobId: job.id }
    }
    return invocation.t('runtime.scheduler.reminderCancelled', { jobId: job.id })
  }

  private formatReminderCommandResponse(
    invocation: CommandInvocationContext<CreateReminderArgs>,
    job: ScheduledJobRecord,
  ): string | Record<string, unknown> {
    const nextRunIso = job.nextRunAt !== null ? new Date(job.nextRunAt).toISOString() : ''
    if (invocation.source === InvocationSource.TOOL) {
      return {
        jobId: job.id,
        scheduleType: job.scheduleType,
        nextRunAt: job.nextRunAt,
        nextRunIso,
        timezone: job.timezone,
        content: invocation.args.content,
      }
    }
    return invocation.t('runtime.scheduler.reminderCreated', {
      jobId: job.id,
      nextRunIso,
      content: invocation.args.content,
    })
  }

  private async handleRemindCommand(
    invocation: CommandInvocationContext<CreateReminderArgs>,
  ): Promise<string | Record<string, unknown>> {
    const settings = this.readSettings()
    const nowMs = this.now()
    const timezone = invocation.args.timezone ?? settings.defaultTimezone
    this.assertValidReminderTimezone(timezone)

    const resolved = resolveReminderSchedule(invocation.args, nowMs)
    this.assertValidReminderTiming(resolved, timezone, nowMs, settings.minReminderCronIntervalMs)

    const creatorKey = resolveReminderCreatorKey(invocation.principal)
    const insertParams = this.buildReminderInsertParams(
      invocation,
      resolved,
      creatorKey,
      timezone,
      settings.maxRetries,
      nowMs,
    )
    const inserted = await this.getStore().insertJobWithCreatorQuota(
      insertParams,
      creatorKey,
      settings.maxRemindersPerUser,
    )
    if (!inserted.ok) {
      throw createReminderUserError(
        SchedulerErrorCode.QUOTA_EXCEEDED,
        `User "${creatorKey}" reached active reminder limit (${String(settings.maxRemindersPerUser)})`,
        'runtime.scheduler.quotaExceeded',
        { limit: settings.maxRemindersPerUser },
        HTTP_STATUS_TOO_MANY_REQUESTS,
      )
    }
    return this.formatReminderCommandResponse(invocation, inserted.job)
  }

  private buildReminderInsertParams(
    invocation: CommandInvocationContext<CreateReminderArgs>,
    resolved: ResolvedReminderSchedule,
    creatorKey: string,
    timezone: string,
    maxRetries: number,
    nowMs: number,
  ): InsertScheduledJobParams {
    const name = `reminder:${invocation.args.content.slice(0, MAX_REMINDER_JOB_NAME_PREVIEW_CHARS)}`
    const validated = this.validatePersistentSchedule(
      {
        name,
        scheduleType: resolved.scheduleType,
        cronExpr: resolved.scheduleType === ScheduleType.CRON ? resolved.cronExpr : undefined,
        runAt: resolved.scheduleType === ScheduleType.ONCE ? resolved.runAt : undefined,
        timezone,
        target: invocation.target,
        handlerKey: REMINDER_HANDLER_KEY,
      },
      timezone,
      nowMs,
    )
    return {
      name,
      pluginId: derivePluginIdFromContext(this.serviceCtx),
      scheduleType: resolved.scheduleType,
      cronExpr: validated.cronExpr,
      runAt: validated.runAt,
      timezone,
      target: invocation.target,
      envelope: {
        handlerKey: REMINDER_HANDLER_KEY,
        misfirePolicy: MisfirePolicy.CATCH_UP_ONCE,
        maxRetries,
        createdByUserId: creatorKey,
        data: {
          content: invocation.args.content,
          mentionCreator: invocation.args.mentionCreator,
          creatorPlatformUid: invocation.principal.platformUid,
          creatorDisplayName: invocation.principal.displayName,
        },
      },
      nextRunAt: validated.nextRunAt,
      nowMs,
    }
  }

  private assertValidReminderTimezone(timezone: string): void {
    try {
      assertValidTimezone(timezone)
    } catch {
      throw createReminderUserError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        `Invalid reminder timezone "${timezone}"`,
        'runtime.scheduler.invalidSchedule',
        { detail: timezone },
      )
    }
  }

  private assertValidReminderTiming(
    resolved: ResolvedReminderSchedule,
    timezone: string,
    nowMs: number,
    minIntervalMs: number,
  ): void {
    if (resolved.scheduleType === ScheduleType.ONCE) {
      if (resolved.runAt <= nowMs) {
        throw createReminderUserError(
          SchedulerErrorCode.INVALID_SCHEDULE,
          'One-shot reminder time must be in the future',
          'runtime.scheduler.invalidSchedule',
          { detail: 'reminder time must be in the future' },
        )
      }
      return
    }
    const { cronExpr } = resolved
    let minGapMs: number
    try {
      minGapMs = computeMinimumCronIntervalMs(cronExpr, nowMs, timezone)
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      throw createReminderUserError(
        SchedulerErrorCode.INVALID_CRON,
        detail,
        'runtime.scheduler.invalidSchedule',
        { detail },
      )
    }
    if (minGapMs < minIntervalMs) {
      const minMinutes = Math.ceil(minIntervalMs / MS_PER_MINUTE)
      throw createReminderUserError(
        SchedulerErrorCode.CRON_INTERVAL_TOO_SHORT,
        `Recurring reminder cron "${cronExpr}" interval is shorter than ${String(minMinutes)} minutes`,
        'runtime.scheduler.cronTooFrequent',
        { minMinutes },
      )
    }
  }

  private scheduleNextHeartbeat(): void {
    if (this.isStopping || this.serviceAbortController.signal.aborted) return
    const tickIntervalMs = Math.max(MIN_TICK_INTERVAL_MS, this.readSettings().tickIntervalMs)
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null
      void this.runHeartbeatTick()
    }, tickIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  private async runHeartbeatTick(): Promise<void> {
    if (this.isStopping || this.serviceAbortController.signal.aborted) return
    try {
      await this.pollAndExecuteDueJobs()
    } catch (error: unknown) {
      if (!this.isStopping) {
        this.serviceCtx
          .logger(SCHEDULER_LOGGER_SCOPE)
          .error({ err: error }, 'scheduler heartbeat poll failed')
      }
    } finally {
      this.scheduleNextHeartbeat()
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private async drainInFlightJobs(): Promise<void> {
    await this.flushPendingHandlerResumes()
    const activeEntries = [...this.inFlightJobs.values()]
    for (const entry of activeEntries) {
      entry.controller.abort()
    }
    await waitForPromisesWithGrace(
      activeEntries.map((entry) => entry.done),
      this.readSettings().shutdownGraceMs,
    )
    for (const remainingJobId of this.inFlightJobs.keys()) {
      if (this.releasedOnShutdownJobIds.has(remainingJobId)) continue
      this.releasedOnShutdownJobIds.add(remainingJobId)
      await this.releaseShutdownLeaseSafely(remainingJobId, SHUTDOWN_GRACE_EXPIRED_LABEL)
    }
    this.shutdownGraceExpiredController.abort()
  }

  private getDeps(): SchedulerDependencyServices {
    return this.serviceCtx as unknown as SchedulerDependencyServices
  }

  private getStore(): ScheduledJobStore {
    if (this.storeInstance === null) {
      this.storeInstance = new ScheduledJobStore(this.getDeps().db)
    }
    return this.storeInstance
  }

  private readSettings(): EffectiveSchedulerSettings {
    const runtimeCfg = this.getDeps().config.getSnapshot().data
      .runtime as ExtendedSchedulerRuntimeConfig
    const section = runtimeCfg.scheduler
    return {
      defaultTimezone: this.options.defaultTimezone ?? section?.defaultTimezone ?? DEFAULT_TIMEZONE,
      tickIntervalMs:
        this.options.tickIntervalMs ?? section?.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS,
      batchSize: this.options.batchSize ?? section?.batchSize ?? DEFAULT_BATCH_SIZE,
      leaseTimeoutMs:
        this.options.leaseTimeoutMs ?? section?.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS,
      jobTimeoutMs: this.options.jobTimeoutMs ?? section?.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
      defaultMisfirePolicy:
        this.options.defaultMisfirePolicy ??
        section?.defaultMisfirePolicy ??
        MisfirePolicy.CATCH_UP_ONCE,
      maxRetries: this.options.maxRetries ?? section?.maxRetries ?? DEFAULT_MAX_RETRIES,
      maxRemindersPerUser:
        this.options.maxRemindersPerUser ??
        section?.maxRemindersPerUser ??
        DEFAULT_MAX_REMINDERS_PER_USER,
      minReminderCronIntervalMs:
        this.options.minReminderCronIntervalMs ?? DEFAULT_MIN_REMINDER_CRON_INTERVAL_MS,
      shutdownGraceMs: this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private scheduleNextCronTick(
    parsed: ParsedCronExpression,
    timezone: string,
    label: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    signal: AbortSignal,
    timerRef: { current: ReturnType<typeof setTimeout> | null },
    afterMs: number,
  ): void {
    if (signal.aborted) return
    const targetMs = computeNextCronRunAt(parsed, afterMs, timezone)
    this.armCronTimerUntil(targetMs, parsed, timezone, label, fn, signal, timerRef)
  }

  private armCronTimerUntil(
    targetMs: number,
    parsed: ParsedCronExpression,
    timezone: string,
    label: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    signal: AbortSignal,
    timerRef: { current: ReturnType<typeof setTimeout> | null },
  ): void {
    if (signal.aborted) return
    const remainingMs = Math.max(1, targetMs - this.now())
    if (remainingMs > MAX_NODE_TIMEOUT_MS) {
      timerRef.current = setTimeout(
        () => this.armCronTimerUntil(targetMs, parsed, timezone, label, fn, signal, timerRef),
        MAX_NODE_TIMEOUT_MS,
      )
      timerRef.current.unref?.()
      return
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (signal.aborted) return
      void Promise.resolve()
        .then(() => fn(signal))
        .catch((error: unknown) => {
          this.serviceCtx
            .logger(SCHEDULER_LOGGER_SCOPE)
            .error({ err: error, cron: label }, 'cron callback failed')
        })
        .finally(() => {
          this.scheduleNextCronTick(
            parsed,
            timezone,
            label,
            fn,
            signal,
            timerRef,
            Math.max(this.now(), targetMs),
          )
        })
    }, remainingMs)
    timerRef.current.unref?.()
  }

  private validatePersistentSchedule(
    input: PersistentJobInput,
    timezone: string,
    nowMs: number,
  ): {
    readonly cronExpr: string | null
    readonly runAt: number | null
    readonly nextRunAt: number
  } {
    if (input.name.trim().length === 0 || input.handlerKey.trim().length === 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        'Persistent job name and handlerKey must be non-empty strings',
        HTTP_STATUS_BAD_REQUEST,
      )
    }
    assertValidTimezone(timezone)

    if (input.scheduleType === ScheduleType.CRON) {
      if (input.cronExpr === undefined || input.cronExpr.trim().length === 0) {
        throw createSchedulerError(
          SchedulerErrorCode.INVALID_CRON,
          'Cron job requires a non-empty cronExpr',
          HTTP_STATUS_BAD_REQUEST,
        )
      }
      const nextRunAt = computeNextCronRunAt(input.cronExpr, nowMs, timezone)
      return { cronExpr: input.cronExpr.trim(), runAt: null, nextRunAt }
    }

    if (input.runAt === undefined || !Number.isFinite(input.runAt) || input.runAt <= 0) {
      throw createSchedulerError(
        SchedulerErrorCode.INVALID_SCHEDULE,
        'One-shot job requires a positive finite runAt epoch timestamp',
        HTTP_STATUS_BAD_REQUEST,
        { runAt: input.runAt },
      )
    }
    const normalizedRunAt = Math.trunc(input.runAt)
    return { cronExpr: null, runAt: normalizedRunAt, nextRunAt: normalizedRunAt }
  }
}
