import type { ControlPlaneAgentSessionSummary } from '@elysia-ai/webui/contracts'
import { PanelLeftClose, Plus } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import type { JSX } from 'react'
import { pickTransition, SPRING_WING_UNFOLD } from '../../lib/motion.ts'
import { StudioButton } from '../ui/index.ts'

/** Minimum viewport width (px) where the session history rail starts expanded. */
export const DEFAULT_SESSION_RAIL_MIN_WIDTH_PX = 1280

const SESSION_RAIL_WIDTH_PX = 260
const DEFAULT_SESSION_TITLE = '新会话'
const HISTORY_TITLE = '会话历史'
const NEW_SESSION_LABEL = '新对话'
const COLLAPSE_HISTORY_TITLE = '收起会话历史'
const DB_OFFLINE_MESSAGE = '历史记录暂时不可用，新的对话仍可正常进行。'
const EMPTY_SESSIONS_MESSAGE = '暂无历史会话'
const JUST_NOW_LABEL = '刚刚'
const MINUTES_AGO_SUFFIX = ' 分钟前'
const HOURS_AGO_SUFFIX = ' 小时前'
const DAYS_AGO_SUFFIX = ' 天前'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000
const WEEK_DAYS = 7
const DEFAULT_LOCALE = 'zh-CN'

const SHORT_DATE_FORMATTER = new Intl.DateTimeFormat(DEFAULT_LOCALE, {
  month: 'numeric',
  day: 'numeric',
})

const RAIL_ASIDE_BASE_CLASS =
  'shrink-0 overflow-hidden bg-[var(--studio-chrome)] flex flex-col min-h-0'
const RAIL_ASIDE_OPEN_CLASS = `${RAIL_ASIDE_BASE_CLASS} studio-hairline-r`
const RAIL_NOTICE_BASE_CLASS = 'p-4 text-xs leading-relaxed'
const SESSION_ROW_BASE_CLASS =
  'studio-press studio-hairline-b w-full px-3.5 py-2.5 text-left text-xs cursor-pointer'
const SESSION_ROW_SELECTED_CLASS = 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const SESSION_ROW_IDLE_CLASS =
  'hover:bg-[var(--studio-surface-hover)] text-[var(--studio-ink-primary)]'

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  webui: '控制台',
  onebot: 'QQ',
  qq: 'QQ 官方',
  telegram: 'Telegram',
  discord: 'Discord',
  lark: '飞书',
  satori: 'Satori',
  bililive: 'B站直播',
}

function formatPlatformLabel(platform: string): string {
  return PLATFORM_LABELS[platform.toLowerCase()] ?? platform
}

function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const elapsedMs = Math.max(0, nowMs - timestampMs)
  if (elapsedMs < MS_PER_MINUTE) return JUST_NOW_LABEL
  if (elapsedMs < MS_PER_HOUR) {
    return `${String(Math.floor(elapsedMs / MS_PER_MINUTE))}${MINUTES_AGO_SUFFIX}`
  }
  if (elapsedMs < MS_PER_DAY) {
    return `${String(Math.floor(elapsedMs / MS_PER_HOUR))}${HOURS_AGO_SUFFIX}`
  }
  const days = Math.floor(elapsedMs / MS_PER_DAY)
  if (days < WEEK_DAYS) return `${String(days)}${DAYS_AGO_SUFFIX}`
  return SHORT_DATE_FORMATTER.format(timestampMs)
}

function SessionHistoryRow(props: {
  readonly session: ControlPlaneAgentSessionSummary
  readonly isSelected: boolean
  readonly friendlyTitle: string
  readonly nowMs: number
  readonly onSelectSession: (sessionId: string) => void
}): JSX.Element {
  const rawTooltip = props.session.conversationKey || props.session.id
  const platformLabel = formatPlatformLabel(props.session.platform)
  const timeLabel = formatRelativeTime(
    props.session.updatedAt || props.session.createdAt,
    props.nowMs,
  )
  const stateClass = props.isSelected ? SESSION_ROW_SELECTED_CLASS : SESSION_ROW_IDLE_CLASS

  return (
    <button
      type="button"
      title={rawTooltip}
      onClick={() => props.onSelectSession(props.session.id)}
      className={`${SESSION_ROW_BASE_CLASS} ${stateClass}`}
    >
      <div className="font-medium truncate">{props.friendlyTitle}</div>
      <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-[var(--studio-ink-muted)]">
        <span className="truncate">{platformLabel}</span>
        <span className="shrink-0">{timeLabel}</span>
      </div>
    </button>
  )
}

function SessionHistoryList(props: {
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSessionId: string | null
  readonly isDbOffline: boolean
  readonly titlesBySessionId: Readonly<Record<string, string>>
  readonly onSelectSession: (sessionId: string) => void
}): JSX.Element {
  if (props.isDbOffline) {
    return (
      <div className={`${RAIL_NOTICE_BASE_CLASS} text-[var(--studio-warn)]`}>
        {DB_OFFLINE_MESSAGE}
      </div>
    )
  }
  if (props.sessions.length === 0) {
    return (
      <div className={`${RAIL_NOTICE_BASE_CLASS} text-[var(--studio-ink-muted)]`}>
        {EMPTY_SESSIONS_MESSAGE}
      </div>
    )
  }

  const nowMs = Date.now()
  return (
    <div>
      {props.sessions.map((session) => (
        <SessionHistoryRow
          key={session.id}
          session={session}
          isSelected={session.id === props.activeSessionId}
          friendlyTitle={props.titlesBySessionId[session.id] ?? DEFAULT_SESSION_TITLE}
          nowMs={nowMs}
          onSelectSession={props.onSelectSession}
        />
      ))}
    </div>
  )
}

/** Props accepted by {@link AgentSessionRail}. */
export interface AgentSessionRailProps {
  readonly isOpen: boolean
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSessionId: string | null
  readonly isDbOffline: boolean
  readonly titlesBySessionId: Readonly<Record<string, string>>
  readonly onSelectSession: (sessionId: string) => void
  readonly onNewSession: () => void
  readonly onClose: () => void
}

/**
 * Animated collapsible session history rail (`0 <-> 260px`) showing friendly session titles,
 * Chinese platform labels, and relative timestamps (with raw identifiers tucked into tooltips).
 *
 * @param props - Rail expansion state, sessions list, titles map, and navigation callbacks.
 * @returns Animated collapsible aside element.
 */
export function AgentSessionRail(props: AgentSessionRailProps): JSX.Element {
  const isReducedMotion = useReducedMotion()
  const transition = pickTransition(isReducedMotion, SPRING_WING_UNFOLD)

  return (
    <motion.aside
      initial={false}
      animate={{
        width: props.isOpen ? SESSION_RAIL_WIDTH_PX : 0,
        opacity: props.isOpen ? 1 : 0,
      }}
      transition={transition}
      aria-hidden={!props.isOpen}
      inert={!props.isOpen}
      className={props.isOpen ? RAIL_ASIDE_OPEN_CLASS : RAIL_ASIDE_BASE_CLASS}
    >
      <div style={{ width: SESSION_RAIL_WIDTH_PX }} className="h-full flex flex-col min-h-0">
        {props.isOpen && (
          <>
            <div className="h-11 px-3.5 flex items-center justify-between gap-2 shrink-0">
              <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
                {HISTORY_TITLE}
              </span>
              <div className="flex items-center gap-1">
                <StudioButton
                  variant="ghost"
                  size="sm"
                  isIconOnly
                  icon={Plus}
                  aria-label={NEW_SESSION_LABEL}
                  title={NEW_SESSION_LABEL}
                  onClick={props.onNewSession}
                />
                <StudioButton
                  variant="ghost"
                  size="sm"
                  isIconOnly
                  icon={PanelLeftClose}
                  aria-label={HISTORY_TITLE}
                  aria-pressed={true}
                  title={COLLAPSE_HISTORY_TITLE}
                  onClick={props.onClose}
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto studio-scroll-stable">
              <SessionHistoryList
                sessions={props.sessions}
                activeSessionId={props.activeSessionId}
                isDbOffline={props.isDbOffline}
                titlesBySessionId={props.titlesBySessionId}
                onSelectSession={props.onSelectSession}
              />
            </div>
          </>
        )}
      </div>
    </motion.aside>
  )
}
