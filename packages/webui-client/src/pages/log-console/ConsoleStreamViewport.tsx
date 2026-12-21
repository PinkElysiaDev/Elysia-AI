import type { ControlPlaneLogEntry } from '@elysia-ai/webui/contracts'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, Copy, Eye } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StudioButton } from '../../components/ui/index.ts'
import {
  CONSOLE_LEVEL_META,
  EMPTY_LOG_SEQ,
  formatConsoleTimestamp,
  formatInlineLogPayload,
  getLatestLogSeq,
  INLINE_GUTTER_PREFIX,
  resolveLogScope,
} from './console-stream-utils.ts'

const LOG_ROW_ESTIMATED_HEIGHT_PX = 24
const LOG_VIRTUAL_OVERSCAN = 16
const INITIAL_VIEWPORT_WIDTH_PX = 960
const INITIAL_VIEWPORT_HEIGHT_PX = 540
const AUTO_FOLLOW_BOTTOM_THRESHOLD_PX = 48
const INITIAL_SCROLL_TOP_PX = 0
const ZERO_UNREAD_COUNT = 0
const SCROLL_BEHAVIOR_AUTO = 'auto'
const SCROLL_BEHAVIOR_SMOOTH = 'smooth'
const WORD_WRAP_CLASS = 'whitespace-pre-wrap break-words'
const NO_WRAP_CLASS = 'whitespace-pre'
const HOVER_ACTION_BUTTON_CLASS = 'h-5 w-5'

type ScrollBehaviorMode = typeof SCROLL_BEHAVIOR_AUTO | typeof SCROLL_BEHAVIOR_SMOOTH

function resolveLineWidthStyle(isWordWrap: boolean): '100%' | 'max-content' {
  return isWordWrap ? '100%' : 'max-content'
}

interface ConsoleLogLineProps {
  readonly entry: ControlPlaneLogEntry
  readonly index: number
  readonly startOffsetPx: number
  readonly isWordWrap: boolean
  readonly measureRef: (node: HTMLElement | null) => void
  readonly onCopy: () => void
  readonly onInspect?: () => void
}

function ConsoleLogLine(props: ConsoleLogLineProps): JSX.Element {
  const { entry, isWordWrap } = props
  const levelMeta = CONSOLE_LEVEL_META[entry.level]
  const scopeLabel = resolveLogScope(entry)
  const payloadLines = useMemo(() => formatInlineLogPayload(entry), [entry])
  const wrapClass = isWordWrap ? WORD_WRAP_CLASS : NO_WRAP_CLASS

  return (
    <div
      ref={props.measureRef}
      data-index={props.index}
      data-testid={`log-row-${String(entry.seq)}`}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: resolveLineWidthStyle(isWordWrap),
        minWidth: '100%',
        transform: `translateY(${String(props.startOffsetPx)}px)`,
      }}
      className={`group px-3 py-[2px] flex items-start gap-2 hover:bg-[var(--studio-surface-hover)] ${levelMeta.rowAccentClass}`}
    >
      <div className="flex-1 min-w-0">
        <div className={`flex items-baseline gap-2 ${wrapClass}`}>
          <span className="shrink-0 text-[var(--studio-ink-muted)] select-text">
            {formatConsoleTimestamp(entry.timestamp)}
          </span>
          <span
            title={levelMeta.chineseLabel}
            className={`shrink-0 whitespace-pre font-medium ${levelMeta.textClass}`}
          >
            {levelMeta.token}
          </span>
          <span className="shrink-0 text-[var(--studio-gilt)]">[{scopeLabel}]</span>
          <span className={`min-w-0 flex-1 text-[var(--studio-ink-primary)] ${wrapClass}`}>
            {entry.message}
          </span>
        </div>
        {payloadLines.length > 0 && (
          <div className="pl-[1.5rem] pt-[1px] pb-[2px] space-y-0 text-[11.5px] leading-[1.45] text-[var(--studio-ink-muted)]">
            {payloadLines.map((line, lineIndex) => (
              <div key={`${String(entry.seq)}-${String(lineIndex)}`} className={wrapClass}>
                <span className="select-none text-[var(--studio-ink-faint)]">
                  {INLINE_GUTTER_PREFIX}
                </span>
                <span className="select-text">{line}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="shrink-0 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity pt-[1px]">
        {props.onInspect !== undefined && (
          <StudioButton
            variant="ghost"
            size="xs"
            isIconOnly
            icon={Eye}
            aria-label={`查看日志详情 ${String(entry.seq)}`}
            title="查看此条日志详情"
            className={HOVER_ACTION_BUTTON_CLASS}
            onClick={props.onInspect}
          />
        )}
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={Copy}
          aria-label={`复制日志 ${String(entry.seq)}`}
          title="复制此条日志"
          className={HOVER_ACTION_BUTTON_CLASS}
          onClick={props.onCopy}
        />
      </div>
    </div>
  )
}

/** Props accepted by {@link ConsoleStreamViewport}. */
export interface ConsoleStreamViewportProps {
  readonly logs: readonly ControlPlaneLogEntry[]
  readonly isWordWrap: boolean
  readonly isAutoFollow: boolean
  readonly clearedAtSeq: number
  readonly onAutoFollowChange: (isEnabled: boolean) => void
  readonly onCopyEntry: (entry: ControlPlaneLogEntry) => void
  readonly onInspectEntry?: (entry: ControlPlaneLogEntry) => void
}

/**
 * Virtualized terminal log viewport with sticky bottom auto-tailing, unread pill badge,
 * inline structured payloads, and per-line hover actions.
 *
 * @param props - Filtered log entries, display modes, and line action callbacks.
 * @returns Scrollable virtualized console stream viewport.
 */
export function ConsoleStreamViewport(props: ConsoleStreamViewportProps): JSX.Element {
  const { onInspectEntry } = props
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const isJumpingSmoothlyRef = useRef(false)
  const lastScrollTopRef = useRef(INITIAL_SCROLL_TOP_PX)
  const lastSeenSeqRef = useRef(EMPTY_LOG_SEQ)
  const [unreadCount, setUnreadCount] = useState(ZERO_UNREAD_COUNT)

  const virtualizer = useVirtualizer({
    count: props.logs.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => LOG_ROW_ESTIMATED_HEIGHT_PX,
    overscan: LOG_VIRTUAL_OVERSCAN,
    initialRect: { width: INITIAL_VIEWPORT_WIDTH_PX, height: INITIAL_VIEWPORT_HEIGHT_PX },
  })

  const scrollToLatest = useCallback(
    (behavior: ScrollBehaviorMode = SCROLL_BEHAVIOR_AUTO) => {
      if (props.logs.length === 0) return
      isJumpingSmoothlyRef.current = behavior === SCROLL_BEHAVIOR_SMOOTH
      virtualizer.scrollToIndex(props.logs.length - 1, { align: 'end', behavior })
      lastSeenSeqRef.current = getLatestLogSeq(props.logs)
      lastScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? INITIAL_SCROLL_TOP_PX
      setUnreadCount(ZERO_UNREAD_COUNT)
    },
    [props.logs, virtualizer],
  )

  useEffect(() => {
    if (props.isAutoFollow) {
      if (props.logs.length === 0) {
        lastSeenSeqRef.current = EMPTY_LOG_SEQ
        setUnreadCount(ZERO_UNREAD_COUNT)
        return
      }
      scrollToLatest(SCROLL_BEHAVIOR_AUTO)
      return
    }
    const newEntriesCount = props.logs.reduce(
      (count, entry) => (entry.seq > lastSeenSeqRef.current ? count + 1 : count),
      ZERO_UNREAD_COUNT,
    )
    setUnreadCount(newEntriesCount)
  }, [props.isAutoFollow, props.logs, scrollToLatest])

  const handleScroll = (): void => {
    const container = scrollContainerRef.current
    if (!container) return
    const currentScrollTop = container.scrollTop
    const isScrollingUp = currentScrollTop < lastScrollTopRef.current
    lastScrollTopRef.current = currentScrollTop

    const distanceFromBottom = container.scrollHeight - currentScrollTop - container.clientHeight
    const isAtBottom = distanceFromBottom <= AUTO_FOLLOW_BOTTOM_THRESHOLD_PX

    if (isAtBottom) {
      isJumpingSmoothlyRef.current = false
      if (!props.isAutoFollow) {
        lastSeenSeqRef.current = getLatestLogSeq(props.logs)
        setUnreadCount(ZERO_UNREAD_COUNT)
        props.onAutoFollowChange(true)
      }
      return
    }

    // Ignore intermediate frames of a programmatic smooth jump unless the user scrolls back up.
    if (isJumpingSmoothlyRef.current && !isScrollingUp) return
    isJumpingSmoothlyRef.current = false

    if (props.isAutoFollow) {
      lastSeenSeqRef.current = getLatestLogSeq(props.logs)
      props.onAutoFollowChange(false)
    }
  }

  const handleJumpToLatest = (): void => {
    props.onAutoFollowChange(true)
    scrollToLatest(SCROLL_BEHAVIOR_SMOOTH)
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollContainerRef}
        role="log"
        aria-live={props.isAutoFollow ? 'polite' : 'off'}
        aria-label="控制台日志流"
        onScroll={handleScroll}
        className={`studio-console !border-0 !rounded-none bg-[var(--studio-chrome)] flex-1 min-h-0 overflow-y-auto select-text py-2 ${
          props.isWordWrap ? 'overflow-x-hidden' : 'overflow-x-auto'
        }`}
      >
        {props.logs.length === 0 ? (
          <div className="h-full flex items-center justify-center text-xs text-[var(--studio-ink-muted)] select-none">
            {props.clearedAtSeq > EMPTY_LOG_SEQ ? '已清屏，等待新日志输出…' : '暂无匹配的日志输出'}
          </div>
        ) : (
          <div
            style={{
              height: `${String(virtualizer.getTotalSize())}px`,
              position: 'relative',
              width: resolveLineWidthStyle(props.isWordWrap),
              minWidth: '100%',
            }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const entry = props.logs[virtualRow.index]
              if (!entry) return null
              return (
                <ConsoleLogLine
                  key={entry.seq}
                  entry={entry}
                  index={virtualRow.index}
                  startOffsetPx={virtualRow.start}
                  isWordWrap={props.isWordWrap}
                  measureRef={virtualizer.measureElement}
                  onCopy={() => props.onCopyEntry(entry)}
                  onInspect={onInspectEntry !== undefined ? () => onInspectEntry(entry) : undefined}
                />
              )
            })}
          </div>
        )}
      </div>

      {!props.isAutoFollow && props.logs.length > 0 && (
        <button
          type="button"
          data-testid="jump-to-latest-logs"
          onClick={handleJumpToLatest}
          className="studio-press absolute right-6 bottom-6 inline-flex items-center gap-1.5 rounded-full border border-[var(--studio-accent-border)] bg-[var(--studio-glass-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--studio-ink-primary)] shadow-[var(--studio-shadow-float)] cursor-pointer hover:border-[var(--studio-crest-border)]"
        >
          <ArrowDown className="w-3.5 h-3.5 text-[var(--studio-crest)]" />
          <span>跳至最新日志</span>
          {unreadCount > ZERO_UNREAD_COUNT && (
            <span className="px-1.5 py-[1px] rounded-full bg-[var(--studio-crest-solid)] text-white text-[10px] studio-mono">
              {unreadCount}
            </span>
          )}
        </button>
      )}
    </div>
  )
}
