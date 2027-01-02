import type { ControlPlaneAgentSessionSummary } from '@elysia-ai/webui/contracts'
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  GitFork,
  PanelLeftClose,
  Plus,
  Trash2,
} from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { type JSX, useState } from 'react'
import { pickTransition, SPRING_WING_UNFOLD } from '../../lib/motion.ts'
import { StudioButton } from '../ui/index.ts'
import { formatCompactTokenCount, sumTokenUsage } from './agent-session-tuning.ts'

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
  'studio-press w-full px-3.5 py-2.5 text-left text-xs cursor-pointer transition-colors'
const SESSION_ROW_WITH_ACTIONS_CLASS = 'group-hover:pr-14'
const SESSION_ROW_SELECTED_CLASS = 'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const SESSION_ROW_IDLE_CLASS =
  'hover:bg-[var(--studio-surface-hover)] text-[var(--studio-ink-primary)]'
const ROW_ACTION_BUTTON_BASE_CLASS =
  'inline-flex h-6 w-6 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-muted)] cursor-pointer transition-colors'
const ROW_ACTION_BUTTON_CLASS = `${ROW_ACTION_BUTTON_BASE_CLASS} hover:bg-[var(--studio-surface)] hover:text-[var(--studio-ink-primary)]`
const MODEL_ID_SEPARATOR = '/'
const TOKEN_SUFFIX = ' tok'
const SESSION_META_SEPARATOR = ' · '
const FORK_SESSION_LABEL = '分叉会话'
const ARCHIVE_SESSION_LABEL = '归档会话'
const UNARCHIVE_SESSION_LABEL = '恢复会话'
const DELETE_SESSION_LABEL = '删除会话'
const CONFIRM_DELETE_LABEL = '确认删除'
const ARCHIVED_SECTION_PREFIX = '已归档会话'
const ARCHIVED_BANNER_TEST_ID = 'agent-archived-readonly-banner'
const ARCHIVED_BANNER_TEXT = '此会话已归档（只读）'
const RESTORE_SESSION_BTN_LABEL = '恢复会话并继续对话'
const ARCHIVED_BANNER_BASE_CLASS =
  'rounded-[var(--studio-radius-sm)] border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--studio-warn)] shrink-0'
const ARCHIVED_BANNER_REGULAR_CLASS = `${ARCHIVED_BANNER_BASE_CLASS} mx-4 sm:mx-6 mt-2 px-3.5 py-2.5`
const ARCHIVED_BANNER_COMPACT_CLASS = `${ARCHIVED_BANNER_BASE_CLASS} mx-3 mt-2.5 px-3 py-2`
const ARCHIVED_TOGGLE_TEST_ID = 'agent-archived-toggle'
const ARCHIVED_LIST_TEST_ID = 'agent-archived-list'
const UNARCHIVE_BTN_TEST_ID = 'agent-unarchive-session-btn'
const DELETE_BTN_TEST_ID = 'agent-delete-session-btn'
const CONFIRM_DELETE_BTN_TEST_ID = 'agent-confirm-delete-session-btn'
const DELETE_ACTION_BUTTON_CLASS = `${ROW_ACTION_BUTTON_BASE_CLASS} hover:bg-[var(--studio-danger-soft)] hover:text-[var(--studio-danger)]`
const CONFIRM_DELETE_PILL_CLASS =
  'inline-flex items-center rounded-full border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--studio-danger)] hover:opacity-90 cursor-pointer transition-opacity'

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

/**
 * Normalize an optional session title by trimming whitespace and collapsing blank values to `null`.
 *
 * @param title - Candidate persisted or live session title.
 * @returns Trimmed non-empty title, or `null` when absent or empty.
 */
export function normalizeOptionalTitle(title: string | null | undefined): string | null {
  if (typeof title !== 'string') return null
  const trimmed = title.trim()
  return trimmed.length > 0 ? trimmed : null
}

function resolveFriendlySessionTitle(
  session: ControlPlaneAgentSessionSummary,
  titlesBySessionId: Readonly<Record<string, string>>,
): string {
  return (
    normalizeOptionalTitle(titlesBySessionId[session.id]) ??
    normalizeOptionalTitle(session.title) ??
    DEFAULT_SESSION_TITLE
  )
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

function extractShortModelLabel(modelId: string): string {
  const slashIndex = modelId.lastIndexOf(MODEL_ID_SEPARATOR)
  return slashIndex >= 0 ? modelId.slice(slashIndex + 1) : modelId
}

function SessionHistoryRow(props: {
  readonly session: ControlPlaneAgentSessionSummary
  readonly isSelected: boolean
  readonly friendlyTitle: string
  readonly nowMs: number
  readonly isReadOnly: boolean
  readonly onSelectSession: (sessionId: string) => void
  readonly onArchiveSession?: (sessionId: string) => void
  readonly onForkSession?: (sessionId: string) => void
}): JSX.Element {
  const { onForkSession, onArchiveSession } = props
  const rawTooltip = props.session.conversationKey || props.session.id
  const platformLabel = formatPlatformLabel(props.session.platform)
  const timeLabel = formatRelativeTime(
    props.session.updatedAt || props.session.createdAt,
    props.nowMs,
  )
  const totalTokens = sumTokenUsage(props.session.tokenUsage)
  const shortModel = props.session.modelId ? extractShortModelLabel(props.session.modelId) : ''
  const hasActions =
    !props.isReadOnly && (onForkSession !== undefined || onArchiveSession !== undefined)
  const stateClass = props.isSelected ? SESSION_ROW_SELECTED_CLASS : SESSION_ROW_IDLE_CLASS

  return (
    <div className="group relative studio-hairline-b">
      <button
        type="button"
        title={rawTooltip}
        onClick={() => props.onSelectSession(props.session.id)}
        className={`${SESSION_ROW_BASE_CLASS} ${stateClass} ${hasActions ? SESSION_ROW_WITH_ACTIONS_CLASS : ''}`}
      >
        <div className="font-medium truncate">{props.friendlyTitle}</div>
        <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-[var(--studio-ink-muted)]">
          <span className="truncate">
            {platformLabel}
            {shortModel ? `${SESSION_META_SEPARATOR}${shortModel}` : ''}
          </span>
          <span className="shrink-0">
            {totalTokens > 0 ? `${formatCompactTokenCount(totalTokens)}${TOKEN_SUFFIX}` : timeLabel}
          </span>
        </div>
      </button>
      {hasActions && (
        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {onForkSession && (
            <button
              type="button"
              aria-label={`${FORK_SESSION_LABEL} ${props.friendlyTitle}`}
              title={FORK_SESSION_LABEL}
              onClick={() => onForkSession(props.session.id)}
              className={ROW_ACTION_BUTTON_CLASS}
            >
              <GitFork className="h-3.5 w-3.5" />
            </button>
          )}
          {onArchiveSession && (
            <button
              type="button"
              aria-label={`${ARCHIVE_SESSION_LABEL} ${props.friendlyTitle}`}
              title={ARCHIVE_SESSION_LABEL}
              onClick={() => onArchiveSession(props.session.id)}
              className={ROW_ACTION_BUTTON_CLASS}
            >
              <Archive className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function SessionHistoryList(props: {
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSessionId: string | null
  readonly isDbOffline: boolean
  readonly isReadOnly: boolean
  readonly titlesBySessionId: Readonly<Record<string, string>>
  readonly onSelectSession: (sessionId: string) => void
  readonly onArchiveSession?: (sessionId: string) => void
  readonly onForkSession?: (sessionId: string) => void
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
          friendlyTitle={resolveFriendlySessionTitle(session, props.titlesBySessionId)}
          nowMs={nowMs}
          isReadOnly={props.isReadOnly}
          onSelectSession={props.onSelectSession}
          onArchiveSession={props.onArchiveSession}
          onForkSession={props.onForkSession}
        />
      ))}
    </div>
  )
}

function ArchivedSessionRow(props: {
  readonly session: ControlPlaneAgentSessionSummary
  readonly friendlyTitle: string
  readonly isReadOnly: boolean
  readonly isConfirmingDelete: boolean
  readonly onUnarchiveSession?: (sessionId: string) => void
  readonly onRequestDelete: (sessionId: string) => void
  readonly onConfirmDelete?: (sessionId: string) => void
}): JSX.Element {
  const { session, friendlyTitle, onUnarchiveSession, onConfirmDelete } = props
  const platformLabel = formatPlatformLabel(session.platform)
  const hasActions =
    !props.isReadOnly && (onUnarchiveSession !== undefined || onConfirmDelete !== undefined)

  return (
    <div className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs text-[var(--studio-ink-muted)] studio-hairline-t">
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium text-[var(--studio-ink-secondary)]">
          {friendlyTitle}
        </div>
        <div className="mt-0.5 text-[11px] truncate">{platformLabel}</div>
      </div>

      {hasActions && (
        <div className="flex items-center gap-1 shrink-0">
          {props.isConfirmingDelete && onConfirmDelete ? (
            <button
              type="button"
              data-testid={CONFIRM_DELETE_BTN_TEST_ID}
              aria-label={`${CONFIRM_DELETE_LABEL} ${friendlyTitle}`}
              onClick={() => onConfirmDelete(session.id)}
              className={CONFIRM_DELETE_PILL_CLASS}
            >
              {CONFIRM_DELETE_LABEL}
            </button>
          ) : (
            <>
              {onUnarchiveSession && (
                <button
                  type="button"
                  data-testid={UNARCHIVE_BTN_TEST_ID}
                  aria-label={`${UNARCHIVE_SESSION_LABEL} ${friendlyTitle}`}
                  title={UNARCHIVE_SESSION_LABEL}
                  onClick={() => onUnarchiveSession(session.id)}
                  className={ROW_ACTION_BUTTON_CLASS}
                >
                  <ArchiveRestore className="h-3.5 w-3.5" />
                </button>
              )}
              {onConfirmDelete && (
                <button
                  type="button"
                  data-testid={DELETE_BTN_TEST_ID}
                  aria-label={`${DELETE_SESSION_LABEL} ${friendlyTitle}`}
                  title={DELETE_SESSION_LABEL}
                  onClick={() => props.onRequestDelete(session.id)}
                  className={DELETE_ACTION_BUTTON_CLASS}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function ArchivedSessionsFooter(props: {
  readonly archivedSessions: readonly ControlPlaneAgentSessionSummary[]
  readonly isReadOnly: boolean
  readonly titlesBySessionId: Readonly<Record<string, string>>
  readonly onUnarchiveSession?: (sessionId: string) => void
  readonly onDeleteSession?: (sessionId: string) => void
}): JSX.Element {
  const [isExpanded, setIsExpanded] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const handleToggle = (): void => {
    if (isExpanded) setConfirmDeleteId(null)
    setIsExpanded((isCurrentlyExpanded) => !isCurrentlyExpanded)
  }

  const handleConfirmDelete = (sessionId: string): void => {
    setConfirmDeleteId(null)
    props.onDeleteSession?.(sessionId)
  }

  return (
    <div className="shrink-0 studio-hairline-t bg-[var(--studio-chrome)]">
      <button
        type="button"
        data-testid={ARCHIVED_TOGGLE_TEST_ID}
        aria-expanded={isExpanded}
        onClick={handleToggle}
        className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer transition-colors"
      >
        <span className="truncate font-medium">
          {`${ARCHIVED_SECTION_PREFIX} (${String(props.archivedSessions.length)})`}
        </span>
        {isExpanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--studio-ink-muted)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--studio-ink-muted)]" />
        )}
      </button>

      {isExpanded && (
        <div
          data-testid={ARCHIVED_LIST_TEST_ID}
          className="max-h-56 overflow-y-auto studio-scroll-stable"
        >
          {props.archivedSessions.map((session) => (
            <ArchivedSessionRow
              key={session.id}
              session={session}
              friendlyTitle={resolveFriendlySessionTitle(session, props.titlesBySessionId)}
              isReadOnly={props.isReadOnly}
              isConfirmingDelete={confirmDeleteId === session.id}
              onUnarchiveSession={props.onUnarchiveSession}
              onRequestDelete={(sessionId) => setConfirmDeleteId(sessionId)}
              onConfirmDelete={props.onDeleteSession ? handleConfirmDelete : undefined}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Read-only warning banner rendered above an archived conversation thread in both
 * {@link AgentWorkspacePage} and {@link AgentCompanionPane}, with a one-click restore trigger.
 *
 * @param props - Session identifier, read-only/compact flags, and unarchive callback.
 * @returns Archived session warning banner element.
 */
export function ArchivedSessionBanner(props: {
  readonly sessionId: string | null
  readonly isReadOnly: boolean
  readonly isCompact?: boolean
  readonly onUnarchiveSession: (sessionId: string) => void
}): JSX.Element {
  const { sessionId } = props
  return (
    <div
      data-testid={ARCHIVED_BANNER_TEST_ID}
      className={props.isCompact ? ARCHIVED_BANNER_COMPACT_CLASS : ARCHIVED_BANNER_REGULAR_CLASS}
    >
      <span>{ARCHIVED_BANNER_TEXT}</span>
      {!props.isReadOnly && sessionId !== null && (
        <StudioButton
          variant="primary"
          size="xs"
          onClick={() => props.onUnarchiveSession(sessionId)}
        >
          {RESTORE_SESSION_BTN_LABEL}
        </StudioButton>
      )}
    </div>
  )
}

/** Props accepted by {@link AgentSessionRail}. */
export interface AgentSessionRailProps {
  readonly isOpen: boolean
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly archivedSessions?: readonly ControlPlaneAgentSessionSummary[]
  readonly activeSessionId: string | null
  readonly isDbOffline: boolean
  readonly isReadOnly?: boolean
  readonly titlesBySessionId: Readonly<Record<string, string>>
  readonly onSelectSession: (sessionId: string) => void
  readonly onNewSession: () => void
  readonly onClose: () => void
  readonly onArchiveSession?: (sessionId: string) => void
  readonly onUnarchiveSession?: (sessionId: string) => void
  readonly onDeleteSession?: (sessionId: string) => void
  readonly onForkSession?: (sessionId: string) => void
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
  const isReadOnly = props.isReadOnly ?? false
  const archivedSessions = props.archivedSessions ?? []
  const hasArchivedSessions = !props.isDbOffline && archivedSessions.length > 0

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
                isReadOnly={isReadOnly}
                titlesBySessionId={props.titlesBySessionId}
                onSelectSession={props.onSelectSession}
                onArchiveSession={props.onArchiveSession}
                onForkSession={props.onForkSession}
              />
            </div>
            {hasArchivedSessions && (
              <ArchivedSessionsFooter
                archivedSessions={archivedSessions}
                isReadOnly={isReadOnly}
                titlesBySessionId={props.titlesBySessionId}
                onUnarchiveSession={props.onUnarchiveSession}
                onDeleteSession={props.onDeleteSession}
              />
            )}
          </>
        )}
      </div>
    </motion.aside>
  )
}
