import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCheck,
  CheckCircle2,
  Clock,
  ExternalLink,
  Orbit,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from 'lucide-react'
import { type JSX, type ReactNode, useCallback, useId, useState } from 'react'
import { isPlainRecord } from '../../components/agent/agent-session-tuning.ts'
import {
  LunarDiamondDot,
  type LunarTone,
  StudioBadge,
  type StudioBadgeTone,
  StudioButton,
  StudioInput,
  StudioModal,
  StudioSectionCard,
  StudioSelect,
  type StudioSelectOptionItem,
  StudioSwitch,
  StudioTable,
  StudioTableBody,
  StudioTableCell,
  StudioTableHead,
  StudioTableHeaderCell,
  StudioTableRow,
  StudioTextarea,
  useStudioToast,
} from '../../components/ui/index.ts'
import { extractErrorMessage } from '../../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  invokeClientRawRpc,
  isServiceUnavailableError,
  RpcClientError,
} from '../../lib/rpc-client.ts'

const OVERVIEW_QUERY_KEY = ['webui', 'super-agent', 'overview'] as const
const TOWER_PANE_TEST_ID = 'super-agent-tower-pane'
const AUTOMATIONS_PANE_TEST_ID = 'super-agent-automations-pane'
const NEW_AUTOMATION_BTN_TEST_ID = 'super-agent-new-automation-btn'

const RPC_GET_OVERVIEW = 'superAgent/getOverview'
const RPC_UPSERT_AUTOMATION = 'superAgent/upsertAutomation'
const RPC_TOGGLE_AUTOMATION = 'superAgent/toggleAutomation'
const RPC_RUN_AUTOMATION_NOW = 'superAgent/runAutomationNow'
const RPC_DELETE_AUTOMATION = 'superAgent/deleteAutomation'
const RPC_UPDATE_GOAL_STATUS = 'superAgent/updateGoalStatus'
const RPC_MARK_REPORT_READ = 'superAgent/markReportRead'

const HTTP_STATUS_NOT_FOUND = 404
const MS_PER_MINUTE = 60_000
const DEFAULT_INTERVAL_MINUTES = 60
const DEFAULT_MAX_STEPS = 16
const MIN_INTERVAL_MINUTES = 1
const MIN_MAX_STEPS = 1
const MAX_MAX_STEPS = 64
const DECIMAL_RADIX = 10
const PROMPT_TEXTAREA_ROWS = 3
const DATETIME_PAD_LENGTH = 2
const DATETIME_PAD_CHAR = '0'
const MONTH_INDEX_OFFSET = 1

const MODE_TOWER = 'tower' as const
const SCHEDULE_KIND_INTERVAL = 'interval' as const
const SCHEDULE_KIND_CRON = 'cron' as const
const SCHEDULE_KIND_ONCE = 'once' as const
const SESSION_MODE_FRESH = 'fresh' as const
const SESSION_MODE_DEDICATED = 'dedicated' as const
const RUN_STATUS_OK = 'ok' as const
const RUN_STATUS_ERROR = 'error' as const
const GOAL_STATUS_ACTIVE = 'active' as const
const GOAL_STATUS_PAUSED = 'paused' as const
const GOAL_STATUS_COMPLETED = 'completed' as const
const GOAL_STATUS_CANCELLED = 'cancelled' as const

const DEFAULT_CRON_EXPR = '0 9 * * *'
const DATE_LOCALE = 'zh-CN'
const TWO_DIGIT_FORMAT = '2-digit' as const
const SESSION_ROUTE_PREFIX = '/?session='

const OFFLINE_EMPTY_TITLE = 'Super Agent 全域自治中枢尚未启用'
const OFFLINE_EMPTY_DESCRIPTION =
  '请先在插件配置中启用「Super Agent 全域自治中枢」实例并等待服务就绪。'
const NEVER_RUN_LABEL = '尚未执行'
const CRON_BADGE_PREFIX = 'Cron: '
const CRON_EMPTY_FALLBACK = '-'
const ONCE_BADGE_LABEL = '单次'
const ONCE_BADGE_SEPARATOR = ' · '
const INTERVAL_BADGE_PREFIX = '每 '
const INTERVAL_BADGE_SUFFIX = ' 分钟'
const RUN_COUNT_SUFFIX = ' 次'

const METRIC_ACTIVE_GOALS_LABEL = '活跃长程目标'
const METRIC_ENABLED_AUTOMATIONS_LABEL = '启用定时任务'
const METRIC_UNREAD_REPORTS_LABEL = '未读自治简报'

const GOALS_SECTION_TITLE = '长程多轮目标'
const GOALS_SECTION_SUBTITLE = '追踪跨轮次自治推进的后台任务与当前状态'
const GOALS_EMPTY_LABEL = '当前暂无长程自治目标'
const GOAL_ROUND_PREFIX = 'Round '
const GOAL_ROUND_SEPARATOR = ' / '
const GOAL_PAUSE_LABEL = '暂停'
const GOAL_RESUME_LABEL = '继续'
const GOAL_COMPLETE_LABEL = '标记完成'
const GOAL_OPEN_SESSION_LABEL = '进入会话'

const REPORTS_SECTION_TITLE = '自治运行简报收件箱'
const REPORTS_SECTION_SUBTITLE = '汇总定时任务、长程目标及诊断任务的最新执行结果'
const REPORTS_EMPTY_LABEL = '暂无自治运行简报'
const REPORT_UNREAD_BADGE_LABEL = '未读'
const REPORT_MARK_READ_LABEL = '标记已读'
const REPORT_MARK_ALL_READ_LABEL = '全部已读'
const REPORT_VIEW_SESSION_LABEL = '查看会话'

const AUTOMATIONS_SECTION_TITLE = '定时与事件自动化'
const AUTOMATIONS_SECTION_SUBTITLE = '管理周期巡检、Cron 调度与单次延迟自治任务'
const AUTOMATIONS_EMPTY_LABEL = '暂无定时自治任务，点击右上角创建第一个任务'
const NEW_AUTOMATION_LABEL = '新建定时自治任务'
const EDIT_AUTOMATION_LABEL = '编辑定时自治任务'
const MODAL_DESCRIPTION = '配置执行周期、会话隔离策略与任务提示词'
const MODAL_CANCEL_LABEL = '取消'
const MODAL_SAVE_LABEL = '保存修改'
const MODAL_CREATE_LABEL = '创建任务'
const FIELD_NAME_LABEL = '任务名称'
const FIELD_NAME_PLACEHOLDER = '例如：每日运行健康巡检'
const FIELD_PROMPT_LABEL = '执行提示词'
const FIELD_PROMPT_PLACEHOLDER = '描述每次触发时希望 Super Agent 自动完成的事项'
const FIELD_SCHEDULE_KIND_LABEL = '调度类型'
const FIELD_INTERVAL_MINUTES_LABEL = '间隔分钟数'
const FIELD_CRON_EXPR_LABEL = 'Cron 表达式'
const FIELD_RUN_AT_LABEL = '执行时间'
const FIELD_SESSION_MODE_LABEL = '会话模式'
const FIELD_MAX_STEPS_LABEL = '最大步数'

const TABLE_COL_NAME = '任务名称'
const TABLE_COL_SCHEDULE = '调度周期'
const TABLE_COL_SESSION_MODE = '会话模式'
const TABLE_COL_STATS = '运行统计'
const TABLE_COL_ENABLED = '启用'
const TABLE_COL_ACTIONS = '操作'
const ACTION_RUN_NOW_LABEL = '立即执行'
const ACTION_TOGGLE_ARIA_PREFIX = '切换 '
const ACTION_EDIT_ARIA_PREFIX = '编辑 '
const ACTION_DELETE_ARIA_PREFIX = '删除 '

const TOAST_UPSERT_SUCCESS = '已保存定时自治任务'
const TOAST_UPSERT_ERROR = '保存定时任务失败'
const TOAST_TOGGLE_ERROR = '切换任务状态失败'
const TOAST_RUN_NOW_SUCCESS = '已触发立即执行'
const TOAST_RUN_NOW_ERROR = '触发执行失败'
const TOAST_DELETE_SUCCESS = '已删除定时自治任务'
const TOAST_DELETE_ERROR = '删除定时任务失败'
const TOAST_UPDATE_GOAL_ERROR = '更新目标状态失败'
const TOAST_MARK_REPORT_ERROR = '标记已读失败'

const FIELD_LABEL_CLASS = 'block text-xs font-medium text-[var(--studio-ink-secondary)]'

/** Supported cadence kinds for autonomous schedules. */
export type AutomationScheduleKind = 'interval' | 'once' | 'cron'

/** Supported session execution modes for autonomous schedules. */
export type AutomationSessionMode = 'dedicated' | 'fresh'

/** Terminal status recorded after an autonomous run or diagnostic report. */
export type AutonomousRunStatus = 'ok' | 'error'

/** Lifecycle states of a long-horizon autonomous goal. */
export type AutonomousGoalStatus = 'active' | 'paused' | 'completed' | 'cancelled'

/** Origin category for an autonomous report entry. */
export type AutonomousReportSourceKind = 'automation' | 'goal' | 'diagnostic'

/** Automation record returned by `superAgent/getOverview`. */
export interface SuperAgentAutomationRecord {
  readonly id: string
  readonly name: string
  readonly prompt: string
  readonly scheduleKind: AutomationScheduleKind
  readonly intervalMs?: number
  readonly runAtMs?: number
  readonly cronExpr?: string
  readonly enabled: boolean
  readonly sessionMode: AutomationSessionMode
  readonly maxSteps: number
  readonly runCount: number
  readonly lastRunAtMs?: number
  readonly lastSessionId?: string
  readonly lastStatus?: AutonomousRunStatus
  readonly lastSummary?: string
}

/** Long-horizon autonomous goal returned by `superAgent/getOverview`. */
export interface SuperAgentGoalRecord {
  readonly id: string
  readonly title: string
  readonly objective: string
  readonly sessionId: string
  readonly status: AutonomousGoalStatus
  readonly currentRound: number
  readonly maxRounds: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** Autonomous report entry returned by `superAgent/getOverview`. */
export interface SuperAgentReportItem {
  readonly id: string
  readonly sourceKind: AutonomousReportSourceKind
  readonly sourceId: string
  readonly title: string
  readonly sessionId: string
  readonly turnId: string
  readonly summary: string
  readonly status: AutonomousRunStatus
  readonly isRead: boolean
  readonly createdAt: number
}

/** Snapshot returned by `superAgent/getOverview`. */
export interface SuperAgentOverviewSnapshot {
  readonly automations: readonly SuperAgentAutomationRecord[]
  readonly goals: readonly SuperAgentGoalRecord[]
  readonly reports: readonly SuperAgentReportItem[]
}

/** Props accepted by {@link SuperAgentWorkbenchPane}. */
export interface SuperAgentWorkbenchPaneProps {
  readonly mode: 'tower' | 'automations'
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly isPluginActive: boolean
  readonly onOpenRoute?: (route: string) => void
}

interface AutomationDraftState {
  readonly id?: string
  readonly name: string
  readonly prompt: string
  readonly scheduleKind: AutomationScheduleKind
  readonly intervalMinutes: string
  readonly cronExpr: string
  readonly runAtLocal: string
  readonly sessionMode: AutomationSessionMode
  readonly maxSteps: string
}

const GOAL_STATUS_META: Readonly<
  Record<AutonomousGoalStatus, { readonly label: string; readonly tone: StudioBadgeTone }>
> = {
  [GOAL_STATUS_ACTIVE]: { label: '进行中', tone: 'accent' },
  [GOAL_STATUS_PAUSED]: { label: '已暂停', tone: 'warn' },
  [GOAL_STATUS_COMPLETED]: { label: '已完成', tone: 'ok' },
  [GOAL_STATUS_CANCELLED]: { label: '已取消', tone: 'neutral' },
}

const REPORT_SOURCE_LABEL: Readonly<Record<AutonomousReportSourceKind, string>> = {
  automation: '定时任务',
  goal: '长程目标',
  diagnostic: '系统诊断',
}

const SESSION_MODE_LABELS: Readonly<Record<AutomationSessionMode, string>> = {
  [SESSION_MODE_FRESH]: '独立新会话',
  [SESSION_MODE_DEDICATED]: '专属持久会话',
}

const SCHEDULE_KIND_OPTIONS: readonly StudioSelectOptionItem[] = [
  { value: SCHEDULE_KIND_INTERVAL, label: '固定间隔' },
  { value: SCHEDULE_KIND_CRON, label: 'Cron 表达式' },
  { value: SCHEDULE_KIND_ONCE, label: '单次执行' },
]

const SESSION_MODE_OPTIONS: readonly StudioSelectOptionItem[] = [
  { value: SESSION_MODE_FRESH, label: SESSION_MODE_LABELS[SESSION_MODE_FRESH] },
  { value: SESSION_MODE_DEDICATED, label: SESSION_MODE_LABELS[SESSION_MODE_DEDICATED] },
]

const EMPTY_OVERVIEW: SuperAgentOverviewSnapshot = {
  automations: [],
  goals: [],
  reports: [],
}

function isOfflinePluginError(error: unknown): boolean {
  if (isServiceUnavailableError(error)) return true
  return error instanceof RpcClientError && error.status === HTTP_STATUS_NOT_FOUND
}

function normalizeOverview(rawValue: unknown): SuperAgentOverviewSnapshot {
  if (!isPlainRecord(rawValue)) return EMPTY_OVERVIEW
  return {
    automations: Array.isArray(rawValue.automations)
      ? (rawValue.automations as SuperAgentAutomationRecord[])
      : EMPTY_OVERVIEW.automations,
    goals: Array.isArray(rawValue.goals)
      ? (rawValue.goals as SuperAgentGoalRecord[])
      : EMPTY_OVERVIEW.goals,
    reports: Array.isArray(rawValue.reports)
      ? (rawValue.reports as SuperAgentReportItem[])
      : EMPTY_OVERVIEW.reports,
  }
}

function buildSessionRoute(sessionId: string): string {
  return `${SESSION_ROUTE_PREFIX}${encodeURIComponent(sessionId)}`
}

function resolveRunStatusTone(status: AutonomousRunStatus | undefined): LunarTone {
  if (status === RUN_STATUS_OK) return 'ok'
  if (status === RUN_STATUS_ERROR) return 'danger'
  return 'idle'
}

function formatTimestamp(timestampMs: number | undefined): string {
  if (timestampMs === undefined || !Number.isFinite(timestampMs)) return NEVER_RUN_LABEL
  return new Date(timestampMs).toLocaleString(DATE_LOCALE, {
    month: TWO_DIGIT_FORMAT,
    day: TWO_DIGIT_FORMAT,
    hour: TWO_DIGIT_FORMAT,
    minute: TWO_DIGIT_FORMAT,
  })
}

function formatScheduleBadgeLabel(automation: SuperAgentAutomationRecord): string {
  if (automation.scheduleKind === SCHEDULE_KIND_CRON) {
    return `${CRON_BADGE_PREFIX}${automation.cronExpr ?? CRON_EMPTY_FALLBACK}`
  }
  if (automation.scheduleKind === SCHEDULE_KIND_ONCE) {
    return automation.runAtMs !== undefined
      ? `${ONCE_BADGE_LABEL}${ONCE_BADGE_SEPARATOR}${formatTimestamp(automation.runAtMs)}`
      : ONCE_BADGE_LABEL
  }
  const minutes = Math.max(
    MIN_INTERVAL_MINUTES,
    Math.round((automation.intervalMs ?? MS_PER_MINUTE) / MS_PER_MINUTE),
  )
  return `${INTERVAL_BADGE_PREFIX}${String(minutes)}${INTERVAL_BADGE_SUFFIX}`
}

function padTwoDigits(value: number): string {
  return String(value).padStart(DATETIME_PAD_LENGTH, DATETIME_PAD_CHAR)
}

function toDatetimeLocalValue(timestampMs: number | undefined): string {
  if (timestampMs === undefined || !Number.isFinite(timestampMs)) return ''
  const date = new Date(timestampMs)
  const datePart = `${String(date.getFullYear())}-${padTwoDigits(date.getMonth() + MONTH_INDEX_OFFSET)}-${padTwoDigits(date.getDate())}`
  const timePart = `${padTwoDigits(date.getHours())}:${padTwoDigits(date.getMinutes())}`
  return `${datePart}T${timePart}`
}

function parseDatetimeLocalMs(rawInput: string): number | null {
  const trimmed = rawInput.trim()
  if (trimmed.length === 0) return null
  const parsedTime = Date.parse(trimmed)
  return Number.isFinite(parsedTime) && parsedTime > 0 ? Math.trunc(parsedTime) : null
}

function parseIntOrDefault(
  rawInput: string,
  minValue: number,
  fallbackValue: number,
  maxValue?: number,
): number {
  const parsed = Number.parseInt(rawInput, DECIMAL_RADIX)
  if (!Number.isFinite(parsed) || parsed < minValue) return fallbackValue
  return maxValue !== undefined ? Math.min(parsed, maxValue) : parsed
}

function createDraftFromAutomation(
  automation: SuperAgentAutomationRecord | null,
): AutomationDraftState {
  if (!automation) {
    return {
      name: '',
      prompt: '',
      scheduleKind: SCHEDULE_KIND_INTERVAL,
      intervalMinutes: String(DEFAULT_INTERVAL_MINUTES),
      cronExpr: DEFAULT_CRON_EXPR,
      runAtLocal: '',
      sessionMode: SESSION_MODE_FRESH,
      maxSteps: String(DEFAULT_MAX_STEPS),
    }
  }
  const intervalMinutes = Math.max(
    MIN_INTERVAL_MINUTES,
    Math.round((automation.intervalMs ?? DEFAULT_INTERVAL_MINUTES * MS_PER_MINUTE) / MS_PER_MINUTE),
  )
  return {
    id: automation.id,
    name: automation.name,
    prompt: automation.prompt,
    scheduleKind: automation.scheduleKind,
    intervalMinutes: String(intervalMinutes),
    cronExpr: automation.cronExpr ?? '',
    runAtLocal: toDatetimeLocalValue(automation.runAtMs),
    sessionMode: automation.sessionMode,
    maxSteps: String(automation.maxSteps),
  }
}

function isScheduleDraftValid(draft: AutomationDraftState): boolean {
  if (draft.scheduleKind === SCHEDULE_KIND_CRON) {
    return draft.cronExpr.trim().length > 0
  }
  if (draft.scheduleKind === SCHEDULE_KIND_ONCE) {
    return parseDatetimeLocalMs(draft.runAtLocal) !== null
  }
  return true
}

function buildUpsertPayload(draft: AutomationDraftState): Readonly<Record<string, unknown>> {
  const maxSteps = parseIntOrDefault(
    draft.maxSteps,
    MIN_MAX_STEPS,
    DEFAULT_MAX_STEPS,
    MAX_MAX_STEPS,
  )
  const basePayload: Record<string, unknown> = {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    prompt: draft.prompt.trim(),
    scheduleKind: draft.scheduleKind,
    sessionMode: draft.sessionMode,
    maxSteps,
  }

  if (draft.scheduleKind === SCHEDULE_KIND_INTERVAL) {
    const minutes = parseIntOrDefault(
      draft.intervalMinutes,
      MIN_INTERVAL_MINUTES,
      DEFAULT_INTERVAL_MINUTES,
    )
    basePayload.intervalMs = minutes * MS_PER_MINUTE
  } else if (draft.scheduleKind === SCHEDULE_KIND_CRON) {
    basePayload.cronExpr = draft.cronExpr.trim()
  } else {
    const runAtMs = parseDatetimeLocalMs(draft.runAtLocal)
    if (runAtMs !== null) {
      basePayload.runAtMs = runAtMs
    }
  }

  return basePayload
}

function useSuperAgentMutations(rpcClient: ControlPlaneRpcClient, onUpsertSuccess: () => void) {
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()

  const refreshOverview = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY })
  }, [queryClient])

  const notifyError = useCallback(
    (error: unknown, fallbackMessage: string): void => {
      pushToast({ tone: 'error', message: extractErrorMessage(error, fallbackMessage) })
    },
    [pushToast],
  )

  const upsertMutation = useMutation({
    mutationFn: (payload: Readonly<Record<string, unknown>>) =>
      invokeClientRawRpc(rpcClient, RPC_UPSERT_AUTOMATION, payload),
    onSuccess: () => {
      pushToast({ tone: 'success', message: TOAST_UPSERT_SUCCESS })
      onUpsertSuccess()
      refreshOverview()
    },
    onError: (error: unknown) => notifyError(error, TOAST_UPSERT_ERROR),
  })

  const toggleMutation = useMutation({
    mutationFn: (input: { readonly id: string; readonly enabled: boolean }) =>
      invokeClientRawRpc(rpcClient, RPC_TOGGLE_AUTOMATION, input),
    onSuccess: refreshOverview,
    onError: (error: unknown) => notifyError(error, TOAST_TOGGLE_ERROR),
  })

  const runNowMutation = useMutation({
    mutationFn: (id: string) => invokeClientRawRpc(rpcClient, RPC_RUN_AUTOMATION_NOW, { id }),
    onSuccess: () => {
      pushToast({ tone: 'success', message: TOAST_RUN_NOW_SUCCESS })
      refreshOverview()
    },
    onError: (error: unknown) => notifyError(error, TOAST_RUN_NOW_ERROR),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => invokeClientRawRpc(rpcClient, RPC_DELETE_AUTOMATION, { id }),
    onSuccess: () => {
      pushToast({ tone: 'success', message: TOAST_DELETE_SUCCESS })
      refreshOverview()
    },
    onError: (error: unknown) => notifyError(error, TOAST_DELETE_ERROR),
  })

  const updateGoalMutation = useMutation({
    mutationFn: (input: { readonly id: string; readonly status: AutonomousGoalStatus }) =>
      invokeClientRawRpc(rpcClient, RPC_UPDATE_GOAL_STATUS, input),
    onSuccess: refreshOverview,
    onError: (error: unknown) => notifyError(error, TOAST_UPDATE_GOAL_ERROR),
  })

  const markReportMutation = useMutation({
    mutationFn: (input: { readonly id?: string; readonly markAll?: boolean }) =>
      invokeClientRawRpc(rpcClient, RPC_MARK_REPORT_READ, input),
    onSuccess: refreshOverview,
    onError: (error: unknown) => notifyError(error, TOAST_MARK_REPORT_ERROR),
  })

  return {
    upsertMutation,
    toggleMutation,
    runNowMutation,
    deleteMutation,
    updateGoalMutation,
    markReportMutation,
  }
}

function OfflineEmptyState(): JSX.Element {
  return (
    <div className="studio-crystal px-6 py-16 flex flex-col items-center justify-center text-center">
      <span className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent)] mb-4">
        <Orbit className="h-5 w-5" />
      </span>
      <h3 className="studio-display-title text-lg text-[var(--studio-ink-primary)]">
        {OFFLINE_EMPTY_TITLE}
      </h3>
      <p className="mt-2 max-w-md text-xs leading-relaxed text-[var(--studio-ink-muted)]">
        {OFFLINE_EMPTY_DESCRIPTION}
      </p>
    </div>
  )
}

function SummaryMetricCard(props: {
  readonly label: string
  readonly value: number
  readonly tone?: StudioBadgeTone
}): JSX.Element {
  return (
    <div className="studio-crystal px-5 py-4 space-y-1.5">
      <div className="studio-overline">{props.label}</div>
      <div className="flex items-center justify-between gap-2">
        <span className="studio-display-title text-2xl tabular-nums text-[var(--studio-ink-primary)]">
          {props.value}
        </span>
        {props.tone && props.value > 0 && (
          <StudioBadge tone={props.tone}>{props.value}</StudioBadge>
        )}
      </div>
    </div>
  )
}

function GoalRow(props: {
  readonly goal: SuperAgentGoalRecord
  readonly isReadOnly: boolean
  readonly isUpdating: boolean
  readonly onUpdateStatus: (id: string, status: AutonomousGoalStatus) => void
  readonly onOpenRoute?: (route: string) => void
}): JSX.Element {
  const { goal } = props
  const statusMeta = GOAL_STATUS_META[goal.status]
  const isActionDisabled = props.isReadOnly || props.isUpdating
  const canComplete = goal.status === GOAL_STATUS_ACTIVE || goal.status === GOAL_STATUS_PAUSED

  return (
    <div className="px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-[var(--studio-ink-primary)]">{goal.title}</span>
          <StudioBadge tone={statusMeta.tone}>{statusMeta.label}</StudioBadge>
          <StudioBadge tone="neutral">
            {`${GOAL_ROUND_PREFIX}${String(goal.currentRound)}${GOAL_ROUND_SEPARATOR}${String(goal.maxRounds)}`}
          </StudioBadge>
        </div>
        <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)]">
          {goal.objective}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        {goal.status === GOAL_STATUS_ACTIVE && (
          <StudioButton
            variant="secondary"
            size="xs"
            icon={Pause}
            disabled={isActionDisabled}
            onClick={() => props.onUpdateStatus(goal.id, GOAL_STATUS_PAUSED)}
          >
            {GOAL_PAUSE_LABEL}
          </StudioButton>
        )}
        {goal.status === GOAL_STATUS_PAUSED && (
          <StudioButton
            variant="secondary"
            size="xs"
            icon={Play}
            disabled={isActionDisabled}
            onClick={() => props.onUpdateStatus(goal.id, GOAL_STATUS_ACTIVE)}
          >
            {GOAL_RESUME_LABEL}
          </StudioButton>
        )}
        {canComplete && (
          <StudioButton
            variant="secondary"
            size="xs"
            icon={CheckCircle2}
            disabled={isActionDisabled}
            onClick={() => props.onUpdateStatus(goal.id, GOAL_STATUS_COMPLETED)}
          >
            {GOAL_COMPLETE_LABEL}
          </StudioButton>
        )}
        <StudioButton
          variant="ghost"
          size="xs"
          icon={ExternalLink}
          onClick={() => props.onOpenRoute?.(buildSessionRoute(goal.sessionId))}
        >
          {GOAL_OPEN_SESSION_LABEL}
        </StudioButton>
      </div>
    </div>
  )
}

function TowerGoalsSection(props: {
  readonly goals: readonly SuperAgentGoalRecord[]
  readonly isReadOnly: boolean
  readonly isUpdating: boolean
  readonly onUpdateStatus: (id: string, status: AutonomousGoalStatus) => void
  readonly onOpenRoute?: (route: string) => void
}): JSX.Element {
  return (
    <StudioSectionCard
      title={GOALS_SECTION_TITLE}
      subtitle={GOALS_SECTION_SUBTITLE}
      hasStar
      isDivided
    >
      {props.goals.length === 0 ? (
        <div className="px-5 py-10 text-center text-xs text-[var(--studio-ink-muted)]">
          {GOALS_EMPTY_LABEL}
        </div>
      ) : (
        props.goals.map((goal) => (
          <GoalRow
            key={goal.id}
            goal={goal}
            isReadOnly={props.isReadOnly}
            isUpdating={props.isUpdating}
            onUpdateStatus={props.onUpdateStatus}
            onOpenRoute={props.onOpenRoute}
          />
        ))
      )}
    </StudioSectionCard>
  )
}

function ReportRow(props: {
  readonly report: SuperAgentReportItem
  readonly isReadOnly: boolean
  readonly isMarking: boolean
  readonly onMarkRead: (id: string) => void
  readonly onOpenRoute?: (route: string) => void
}): JSX.Element {
  const { report } = props
  return (
    <div
      className={`px-5 py-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between ${
        report.isRead ? 'opacity-75' : ''
      }`}
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <LunarDiamondDot
            tone={resolveRunStatusTone(report.status)}
            isBreathing={!report.isRead}
          />
          <span className="text-sm font-medium text-[var(--studio-ink-primary)]">
            {report.title}
          </span>
          <StudioBadge tone="neutral">{REPORT_SOURCE_LABEL[report.sourceKind]}</StudioBadge>
          {!report.isRead && <StudioBadge tone="accent">{REPORT_UNREAD_BADGE_LABEL}</StudioBadge>}
          <span className="text-[11px] text-[var(--studio-ink-muted)] tabular-nums">
            {formatTimestamp(report.createdAt)}
          </span>
        </div>
        <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)]">
          {report.summary}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        {!report.isRead && (
          <StudioButton
            variant="secondary"
            size="xs"
            disabled={props.isReadOnly || props.isMarking}
            onClick={() => props.onMarkRead(report.id)}
          >
            {REPORT_MARK_READ_LABEL}
          </StudioButton>
        )}
        <StudioButton
          variant="ghost"
          size="xs"
          icon={ExternalLink}
          onClick={() => props.onOpenRoute?.(buildSessionRoute(report.sessionId))}
        >
          {REPORT_VIEW_SESSION_LABEL}
        </StudioButton>
      </div>
    </div>
  )
}

function TowerReportsSection(props: {
  readonly reports: readonly SuperAgentReportItem[]
  readonly unreadCount: number
  readonly isReadOnly: boolean
  readonly isMarking: boolean
  readonly onMarkRead: (id: string) => void
  readonly onMarkAllRead: () => void
  readonly onOpenRoute?: (route: string) => void
}): JSX.Element {
  return (
    <StudioSectionCard
      title={REPORTS_SECTION_TITLE}
      subtitle={REPORTS_SECTION_SUBTITLE}
      hasStar
      isDivided
      actions={
        props.unreadCount > 0 ? (
          <StudioButton
            variant="secondary"
            size="xs"
            icon={CheckCheck}
            disabled={props.isReadOnly || props.isMarking}
            onClick={props.onMarkAllRead}
          >
            {REPORT_MARK_ALL_READ_LABEL}
          </StudioButton>
        ) : undefined
      }
    >
      {props.reports.length === 0 ? (
        <div className="px-5 py-10 text-center text-xs text-[var(--studio-ink-muted)]">
          {REPORTS_EMPTY_LABEL}
        </div>
      ) : (
        props.reports.map((report) => (
          <ReportRow
            key={report.id}
            report={report}
            isReadOnly={props.isReadOnly}
            isMarking={props.isMarking}
            onMarkRead={props.onMarkRead}
            onOpenRoute={props.onOpenRoute}
          />
        ))
      )}
    </StudioSectionCard>
  )
}

function TowerOverviewView(props: {
  readonly overview: SuperAgentOverviewSnapshot
  readonly isReadOnly: boolean
  readonly isUpdatingGoal: boolean
  readonly isMarkingReport: boolean
  readonly onUpdateGoalStatus: (id: string, status: AutonomousGoalStatus) => void
  readonly onMarkReportRead: (id: string) => void
  readonly onMarkAllReportsRead: () => void
  readonly onOpenRoute?: (route: string) => void
}): JSX.Element {
  const { overview } = props
  const activeGoalsCount = overview.goals.filter(
    (goal) => goal.status === GOAL_STATUS_ACTIVE,
  ).length
  const enabledAutomationsCount = overview.automations.filter((item) => item.enabled).length
  const unreadReportsCount = overview.reports.filter((report) => !report.isRead).length

  return (
    <div data-testid={TOWER_PANE_TEST_ID} className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <SummaryMetricCard
          label={METRIC_ACTIVE_GOALS_LABEL}
          value={activeGoalsCount}
          tone="accent"
        />
        <SummaryMetricCard
          label={METRIC_ENABLED_AUTOMATIONS_LABEL}
          value={enabledAutomationsCount}
          tone="ok"
        />
        <SummaryMetricCard
          label={METRIC_UNREAD_REPORTS_LABEL}
          value={unreadReportsCount}
          tone="warn"
        />
      </div>

      <TowerGoalsSection
        goals={overview.goals}
        isReadOnly={props.isReadOnly}
        isUpdating={props.isUpdatingGoal}
        onUpdateStatus={props.onUpdateGoalStatus}
        onOpenRoute={props.onOpenRoute}
      />

      <TowerReportsSection
        reports={overview.reports}
        unreadCount={unreadReportsCount}
        isReadOnly={props.isReadOnly}
        isMarking={props.isMarkingReport}
        onMarkRead={props.onMarkReportRead}
        onMarkAllRead={props.onMarkAllReportsRead}
        onOpenRoute={props.onOpenRoute}
      />
    </div>
  )
}

function ModalField(props: {
  readonly label: string
  readonly htmlFor?: string
  readonly children: ReactNode
}): JSX.Element {
  return (
    <div className="space-y-1.5">
      {props.htmlFor !== undefined ? (
        <label htmlFor={props.htmlFor} className={FIELD_LABEL_CLASS}>
          {props.label}
        </label>
      ) : (
        <span className={FIELD_LABEL_CLASS}>{props.label}</span>
      )}
      {props.children}
    </div>
  )
}

function ScheduleCadenceField(props: {
  readonly draft: AutomationDraftState
  readonly onChangeDraft: (updater: (current: AutomationDraftState) => AutomationDraftState) => void
}): JSX.Element {
  const inputId = useId()
  const { draft } = props

  if (draft.scheduleKind === SCHEDULE_KIND_CRON) {
    return (
      <ModalField label={FIELD_CRON_EXPR_LABEL} htmlFor={inputId}>
        <StudioInput
          id={inputId}
          aria-label={FIELD_CRON_EXPR_LABEL}
          size="sm"
          isMono
          placeholder={DEFAULT_CRON_EXPR}
          value={draft.cronExpr}
          onChange={(event) =>
            props.onChangeDraft((current) => ({ ...current, cronExpr: event.target.value }))
          }
        />
      </ModalField>
    )
  }

  if (draft.scheduleKind === SCHEDULE_KIND_ONCE) {
    return (
      <ModalField label={FIELD_RUN_AT_LABEL} htmlFor={inputId}>
        <StudioInput
          id={inputId}
          aria-label={FIELD_RUN_AT_LABEL}
          type="datetime-local"
          size="sm"
          value={draft.runAtLocal}
          onChange={(event) =>
            props.onChangeDraft((current) => ({ ...current, runAtLocal: event.target.value }))
          }
        />
      </ModalField>
    )
  }

  return (
    <ModalField label={FIELD_INTERVAL_MINUTES_LABEL} htmlFor={inputId}>
      <StudioInput
        id={inputId}
        aria-label={FIELD_INTERVAL_MINUTES_LABEL}
        type="number"
        size="sm"
        isMono
        min={MIN_INTERVAL_MINUTES}
        value={draft.intervalMinutes}
        onChange={(event) =>
          props.onChangeDraft((current) => ({
            ...current,
            intervalMinutes: event.target.value,
          }))
        }
      />
    </ModalField>
  )
}

function AutomationEditorModal(props: {
  readonly isOpen: boolean
  readonly draft: AutomationDraftState
  readonly isSaving: boolean
  readonly onChangeDraft: (updater: (current: AutomationDraftState) => AutomationDraftState) => void
  readonly onClose: () => void
  readonly onSubmit: () => void
}): JSX.Element {
  const nameInputId = useId()
  const promptInputId = useId()
  const maxStepsInputId = useId()
  const { draft } = props
  const isEditing = Boolean(draft.id)
  const canSubmit =
    draft.name.trim().length > 0 && draft.prompt.trim().length > 0 && isScheduleDraftValid(draft)

  return (
    <StudioModal
      isOpen={props.isOpen}
      onClose={props.onClose}
      title={isEditing ? EDIT_AUTOMATION_LABEL : NEW_AUTOMATION_LABEL}
      description={MODAL_DESCRIPTION}
      icon={Clock}
      footer={
        <div className="flex items-center justify-end gap-2">
          <StudioButton variant="secondary" size="sm" onClick={props.onClose}>
            {MODAL_CANCEL_LABEL}
          </StudioButton>
          <StudioButton
            variant="primary"
            size="sm"
            isLoading={props.isSaving}
            disabled={!canSubmit || props.isSaving}
            onClick={props.onSubmit}
          >
            {isEditing ? MODAL_SAVE_LABEL : MODAL_CREATE_LABEL}
          </StudioButton>
        </div>
      }
    >
      <div className="space-y-4">
        <ModalField label={FIELD_NAME_LABEL} htmlFor={nameInputId}>
          <StudioInput
            id={nameInputId}
            aria-label={FIELD_NAME_LABEL}
            size="sm"
            placeholder={FIELD_NAME_PLACEHOLDER}
            value={draft.name}
            onChange={(event) =>
              props.onChangeDraft((current) => ({ ...current, name: event.target.value }))
            }
          />
        </ModalField>

        <ModalField label={FIELD_PROMPT_LABEL} htmlFor={promptInputId}>
          <StudioTextarea
            id={promptInputId}
            aria-label={FIELD_PROMPT_LABEL}
            rows={PROMPT_TEXTAREA_ROWS}
            placeholder={FIELD_PROMPT_PLACEHOLDER}
            value={draft.prompt}
            onChange={(event) =>
              props.onChangeDraft((current) => ({ ...current, prompt: event.target.value }))
            }
          />
        </ModalField>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <ModalField label={FIELD_SCHEDULE_KIND_LABEL}>
            <StudioSelect
              aria-label={FIELD_SCHEDULE_KIND_LABEL}
              size="sm"
              options={SCHEDULE_KIND_OPTIONS}
              value={draft.scheduleKind}
              onValueChange={(nextValue) =>
                props.onChangeDraft((current) => ({
                  ...current,
                  scheduleKind: nextValue as AutomationScheduleKind,
                }))
              }
            />
          </ModalField>

          <ScheduleCadenceField draft={draft} onChangeDraft={props.onChangeDraft} />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <ModalField label={FIELD_SESSION_MODE_LABEL}>
            <StudioSelect
              aria-label={FIELD_SESSION_MODE_LABEL}
              size="sm"
              options={SESSION_MODE_OPTIONS}
              value={draft.sessionMode}
              onValueChange={(nextValue) =>
                props.onChangeDraft((current) => ({
                  ...current,
                  sessionMode: nextValue as AutomationSessionMode,
                }))
              }
            />
          </ModalField>

          <ModalField label={FIELD_MAX_STEPS_LABEL} htmlFor={maxStepsInputId}>
            <StudioInput
              id={maxStepsInputId}
              aria-label={FIELD_MAX_STEPS_LABEL}
              type="number"
              size="sm"
              isMono
              min={MIN_MAX_STEPS}
              max={MAX_MAX_STEPS}
              value={draft.maxSteps}
              onChange={(event) =>
                props.onChangeDraft((current) => ({ ...current, maxSteps: event.target.value }))
              }
            />
          </ModalField>
        </div>
      </div>
    </StudioModal>
  )
}

function AutomationTableRow(props: {
  readonly automation: SuperAgentAutomationRecord
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly isRunningNow: boolean
  readonly isDeleting: boolean
  readonly onToggle: (id: string, enabled: boolean) => void
  readonly onRunNow: (id: string) => void
  readonly onEdit: (automation: SuperAgentAutomationRecord) => void
  readonly onDelete: (id: string) => void
}): JSX.Element {
  const { automation } = props
  return (
    <StudioTableRow>
      <StudioTableCell>
        <div className="space-y-0.5 max-w-xs">
          <div className="font-medium text-[var(--studio-ink-primary)] truncate">
            {automation.name}
          </div>
          <div className="text-[11px] text-[var(--studio-ink-muted)] truncate">
            {automation.prompt}
          </div>
        </div>
      </StudioTableCell>
      <StudioTableCell>
        <StudioBadge tone="neutral">{formatScheduleBadgeLabel(automation)}</StudioBadge>
      </StudioTableCell>
      <StudioTableCell>
        <span className="text-xs text-[var(--studio-ink-secondary)]">
          {SESSION_MODE_LABELS[automation.sessionMode]}
        </span>
      </StudioTableCell>
      <StudioTableCell>
        <div className="flex items-center gap-2 text-xs text-[var(--studio-ink-secondary)]">
          <LunarDiamondDot tone={resolveRunStatusTone(automation.lastStatus)} />
          <span className="tabular-nums">{`${String(automation.runCount)}${RUN_COUNT_SUFFIX}`}</span>
        </div>
      </StudioTableCell>
      <StudioTableCell>
        <StudioSwitch
          size="sm"
          isChecked={automation.enabled}
          disabled={props.isReadOnly || props.isToggling}
          ariaLabel={`${ACTION_TOGGLE_ARIA_PREFIX}${automation.name}`}
          onCheckedChange={(enabled) => props.onToggle(automation.id, enabled)}
        />
      </StudioTableCell>
      <StudioTableCell align="right">
        <div className="inline-flex items-center gap-1">
          <StudioButton
            variant="ghost"
            size="xs"
            icon={Play}
            disabled={props.isReadOnly || props.isRunningNow}
            onClick={() => props.onRunNow(automation.id)}
          >
            {ACTION_RUN_NOW_LABEL}
          </StudioButton>
          <StudioButton
            variant="ghost"
            size="xs"
            isIconOnly
            icon={Pencil}
            aria-label={`${ACTION_EDIT_ARIA_PREFIX}${automation.name}`}
            disabled={props.isReadOnly}
            onClick={() => props.onEdit(automation)}
          />
          <StudioButton
            variant="danger-ghost"
            size="xs"
            isIconOnly
            icon={Trash2}
            aria-label={`${ACTION_DELETE_ARIA_PREFIX}${automation.name}`}
            disabled={props.isReadOnly || props.isDeleting}
            onClick={() => props.onDelete(automation.id)}
          />
        </div>
      </StudioTableCell>
    </StudioTableRow>
  )
}

function AutomationsTableSection(props: {
  readonly automations: readonly SuperAgentAutomationRecord[]
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly isRunningNow: boolean
  readonly isDeleting: boolean
  readonly onCreate: () => void
  readonly onToggle: (id: string, enabled: boolean) => void
  readonly onRunNow: (id: string) => void
  readonly onEdit: (automation: SuperAgentAutomationRecord) => void
  readonly onDelete: (id: string) => void
}): JSX.Element {
  return (
    <StudioSectionCard
      title={AUTOMATIONS_SECTION_TITLE}
      subtitle={AUTOMATIONS_SECTION_SUBTITLE}
      hasStar
      actions={
        <StudioButton
          variant="primary"
          size="sm"
          icon={Plus}
          data-testid={NEW_AUTOMATION_BTN_TEST_ID}
          disabled={props.isReadOnly}
          onClick={props.onCreate}
        >
          {NEW_AUTOMATION_LABEL}
        </StudioButton>
      }
    >
      {props.automations.length === 0 ? (
        <div className="px-5 py-12 text-center text-xs text-[var(--studio-ink-muted)]">
          {AUTOMATIONS_EMPTY_LABEL}
        </div>
      ) : (
        <StudioTable>
          <StudioTableHead>
            <tr>
              <StudioTableHeaderCell>{TABLE_COL_NAME}</StudioTableHeaderCell>
              <StudioTableHeaderCell>{TABLE_COL_SCHEDULE}</StudioTableHeaderCell>
              <StudioTableHeaderCell>{TABLE_COL_SESSION_MODE}</StudioTableHeaderCell>
              <StudioTableHeaderCell>{TABLE_COL_STATS}</StudioTableHeaderCell>
              <StudioTableHeaderCell>{TABLE_COL_ENABLED}</StudioTableHeaderCell>
              <StudioTableHeaderCell align="right">{TABLE_COL_ACTIONS}</StudioTableHeaderCell>
            </tr>
          </StudioTableHead>
          <StudioTableBody>
            {props.automations.map((automation) => (
              <AutomationTableRow
                key={automation.id}
                automation={automation}
                isReadOnly={props.isReadOnly}
                isToggling={props.isToggling}
                isRunningNow={props.isRunningNow}
                isDeleting={props.isDeleting}
                onToggle={props.onToggle}
                onRunNow={props.onRunNow}
                onEdit={props.onEdit}
                onDelete={props.onDelete}
              />
            ))}
          </StudioTableBody>
        </StudioTable>
      )}
    </StudioSectionCard>
  )
}

/**
 * Control Tower and Scheduled Automations workbench pane for `@elysia-ai/plugin-super-agent`.
 */
export function SuperAgentWorkbenchPane(props: SuperAgentWorkbenchPaneProps): JSX.Element {
  const { mode, rpcClient, isReadOnly, isPluginActive, onOpenRoute } = props
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [draft, setDraft] = useState<AutomationDraftState>(() => createDraftFromAutomation(null))

  const overviewQuery = useQuery({
    queryKey: OVERVIEW_QUERY_KEY,
    queryFn: ({ signal }) => invokeClientRawRpc(rpcClient, RPC_GET_OVERVIEW, {}, signal),
    enabled: isPluginActive,
    retry: false,
  })

  const closeModal = useCallback((): void => setIsModalOpen(false), [])
  const mutations = useSuperAgentMutations(rpcClient, closeModal)

  if (!isPluginActive || isOfflinePluginError(overviewQuery.error)) {
    return (
      <div
        data-testid={mode === MODE_TOWER ? TOWER_PANE_TEST_ID : AUTOMATIONS_PANE_TEST_ID}
        className="space-y-6"
      >
        <OfflineEmptyState />
      </div>
    )
  }

  const overview = normalizeOverview(overviewQuery.data)

  if (mode === MODE_TOWER) {
    return (
      <TowerOverviewView
        overview={overview}
        isReadOnly={isReadOnly}
        isUpdatingGoal={mutations.updateGoalMutation.isPending}
        isMarkingReport={mutations.markReportMutation.isPending}
        onUpdateGoalStatus={(id, status) => mutations.updateGoalMutation.mutate({ id, status })}
        onMarkReportRead={(id) => mutations.markReportMutation.mutate({ id })}
        onMarkAllReportsRead={() => mutations.markReportMutation.mutate({ markAll: true })}
        onOpenRoute={onOpenRoute}
      />
    )
  }

  const openEditorFor = (automation: SuperAgentAutomationRecord | null): void => {
    setDraft(createDraftFromAutomation(automation))
    setIsModalOpen(true)
  }

  return (
    <div data-testid={AUTOMATIONS_PANE_TEST_ID} className="space-y-6">
      <AutomationsTableSection
        automations={overview.automations}
        isReadOnly={isReadOnly}
        isToggling={mutations.toggleMutation.isPending}
        isRunningNow={mutations.runNowMutation.isPending}
        isDeleting={mutations.deleteMutation.isPending}
        onCreate={() => openEditorFor(null)}
        onToggle={(id, enabled) => mutations.toggleMutation.mutate({ id, enabled })}
        onRunNow={(id) => mutations.runNowMutation.mutate(id)}
        onEdit={openEditorFor}
        onDelete={(id) => mutations.deleteMutation.mutate(id)}
      />

      <AutomationEditorModal
        isOpen={isModalOpen}
        draft={draft}
        isSaving={mutations.upsertMutation.isPending}
        onChangeDraft={setDraft}
        onClose={closeModal}
        onSubmit={() => mutations.upsertMutation.mutate(buildUpsertPayload(draft))}
      />
    </div>
  )
}
