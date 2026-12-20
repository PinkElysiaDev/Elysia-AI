import type { ControlPlaneAgentSessionSummary } from '@elysia-ai/webui/contracts'
import { Plus } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import type { JSX } from 'react'
import { pickTransition, SPRING_WING_UNFOLD } from '../../lib/motion.ts'
import { StudioButton } from '../ui/index.ts'

/** Minimum viewport width (px) where the session history rail starts expanded. */
export const DEFAULT_SESSION_RAIL_MIN_WIDTH_PX = 1280

const SESSION_RAIL_WIDTH_PX = 260
const DEFAULT_SESSION_TITLE = '新会话'
const DB_OFFLINE_MESSAGE = '历史记录暂时不可用，新的对话仍可正常进行。'
const EMPTY_SESSIONS_MESSAGE = '暂无历史会话，发起第一条对话即可自动保存。'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000
const WEEK_DAYS = 7
const DEFAULT_LOCALE = 'zh-CN'

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  webui: '控制台',
  onebot: 'QQ',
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
  if (elapsedMs < MS_PER_MINUTE) return '刚刚'
  if (elapsedMs < MS_PER_HOUR) return `${String(Math.floor(elapsedMs / MS_PER_MINUTE))} 分钟前`
  if (elapsedMs < MS_PER_DAY) return `${String(Math.floor(elapsedMs / MS_PER_HOUR))} 小时前`
  const days = Math.floor(elapsedMs / MS_PER_DAY)
  if (days < WEEK_DAYS) return `${String(days)} 天前`
  return new Intl.DateTimeFormat(DEFAULT_LOCALE, { month: 'numeric', day: 'numeric' }).format(
    timestampMs,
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
      <div className="p-4 text-xs leading-relaxed text-[var(--studio-warn)]">
        {DB_OFFLINE_MESSAGE}
      </div>
    )
  }
  if (props.sessions.length === 0) {
    return (
      <div className="p-4 text-xs leading-relaxed text-[var(--studio-ink-muted)]">
        {EMPTY_SESSIONS_MESSAGE}
      </div>
    )
  }

  const nowMs = Date.now()
  return (
    <div>
      {props.sessions.map((session) => {
        const isSelected = session.id === props.activeSessionId
        const friendlyTitle = props.titlesBySessionId[session.id] ?? DEFAULT_SESSION_TITLE
        const rawTooltip = session.conversationKey || session.id
        const platformLabel = formatPlatformLabel(session.platform)
        const timeLabel = formatRelativeTime(session.updatedAt || session.createdAt, nowMs)

        return (
          <button
            key={session.id}
            type="button"
            title={rawTooltip}
            onClick={() => props.onSelectSession(session.id)}
            className={`studio-press studio-hairline-b w-full px-3.5 py-2.5 text-left text-xs cursor-pointer ${
              isSelected
                ? 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                : 'hover:bg-[var(--studio-surface-hover)] text-[var(--studio-ink-primary)]'
            }`}
          >
            <div className="font-medium truncate">{friendlyTitle}</div>
            <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-[var(--studio-ink-muted)]">
              <span className="truncate">{platformLabel}</span>
              <span className="shrink-0">{timeLabel}</span>
            </div>
          </button>
        )
      })}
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
}

/**
 * Animated collapsible session history rail (`0 <-> 260px`) showing friendly session titles,
 * Chinese platform labels, and relative timestamps (with raw identifiers tucked into tooltips).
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
      className={`shrink-0 overflow-hidden bg-[var(--studio-chrome)] flex flex-col min-h-0 ${
        props.isOpen ? 'studio-hairline-r' : ''
      }`}
    >
      <div style={{ width: SESSION_RAIL_WIDTH_PX }} className="h-full flex flex-col min-h-0">
        <div className="px-3 py-2.5 flex items-center justify-between gap-2 studio-hairline-b shrink-0">
          <span className="text-xs font-semibold tracking-wide text-[var(--studio-ink-secondary)]">
            会话历史
          </span>
          <StudioButton variant="secondary" size="xs" icon={Plus} onClick={props.onNewSession}>
            新对话
          </StudioButton>
        </div>
        <div className="flex-1 overflow-y-auto">
          {props.isOpen && (
            <SessionHistoryList
              sessions={props.sessions}
              activeSessionId={props.activeSessionId}
              isDbOffline={props.isDbOffline}
              titlesBySessionId={props.titlesBySessionId}
              onSelectSession={props.onSelectSession}
            />
          )}
        </div>
      </div>
    </motion.aside>
  )
}
