import type { ControlPlaneLogEntry, ControlPlaneLogLevel } from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, ChevronRight, Copy, Pause, Play, Search, Trash2 } from 'lucide-react'
import { type JSX, useEffect, useMemo, useRef, useState } from 'react'
import {
  LunarDiamondDot,
  StudioButton,
  StudioCollapse,
  useStudioToast,
} from '../components/ui/index.ts'
import { LOG_LEVEL_META, LOG_LEVEL_OPTIONS } from '../lib/display-labels.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'

const LOG_ROW_ESTIMATED_HEIGHT_PX = 34
const LOG_VIRTUAL_OVERSCAN = 12
const INITIAL_LOGS_FETCH_LIMIT = 500
const INITIAL_VIEWPORT_WIDTH_PX = 800
const INITIAL_VIEWPORT_HEIGHT_PX = 480
const TIME_SLICE_LENGTH = 8
const FIELDS_JSON_INDENT = 2

const LOG_LEVEL_FILTER_OPTIONS: readonly {
  readonly value: 'all' | ControlPlaneLogLevel
  readonly label: string
}[] = [{ value: 'all', label: '全部级别' }, ...LOG_LEVEL_OPTIONS]

/** Props accepted by `LogsPage`. */
export interface LogsPageProps {
  /** Strongly typed RPC client fetching historical tail logs from kernel ring buffer. */
  readonly rpcClient: ControlPlaneRpcClient
}

function formatLogTimestamp(timestamp: number): string {
  return new Date(timestamp).toTimeString().slice(0, TIME_SLICE_LENGTH)
}

function formatLogClipboardText(entry: ControlPlaneLogEntry): string {
  const levelLabel = LOG_LEVEL_META[entry.level].label
  const sourceLabel = entry.plugin ?? entry.scope
  const header = `[${formatLogTimestamp(entry.timestamp)}] [${levelLabel}] [${sourceLabel}] ${entry.message}`
  const extras: string[] = []
  if (entry.traceId) extras.push(`traceId: ${entry.traceId}`)
  if (entry.fields && Object.keys(entry.fields).length > 0) {
    extras.push(JSON.stringify(entry.fields, null, FIELDS_JSON_INDENT))
  }
  return extras.length > 0 ? `${header}\n${extras.join('\n')}` : header
}

function isMatchingLogFilters(
  entry: ControlPlaneLogEntry,
  levelFilter: 'all' | ControlPlaneLogLevel,
  normalizedQuery: string,
): boolean {
  if (levelFilter !== 'all' && entry.level !== levelFilter) return false
  if (normalizedQuery.length === 0) return true
  return (
    entry.message.toLowerCase().includes(normalizedQuery) ||
    entry.scope.toLowerCase().includes(normalizedQuery) ||
    (entry.plugin?.toLowerCase().includes(normalizedQuery) ?? false) ||
    (entry.traceId?.toLowerCase().includes(normalizedQuery) ?? false)
  )
}

function LogsToolbarActions(props: {
  readonly isAutoFollow: boolean
  readonly totalCount: number
  readonly onToggleFollow: () => void
  readonly onClear: () => void
}): JSX.Element {
  return (
    <>
      <StudioButton
        variant="secondary"
        size="xs"
        icon={props.isAutoFollow ? Pause : Play}
        onClick={props.onToggleFollow}
      >
        {props.isAutoFollow ? '暂停跟随' : '恢复跟随'}
      </StudioButton>
      <StudioButton variant="secondary" size="xs" icon={Trash2} onClick={props.onClear}>
        清空实时流
      </StudioButton>
      <span className="text-[11px] studio-mono text-[var(--studio-ink-muted)]">
        {props.totalCount} 条
      </span>
    </>
  )
}

function LogsFilterToolbar(props: {
  readonly searchKeyword: string
  readonly levelFilter: 'all' | ControlPlaneLogLevel
  readonly isAutoFollow: boolean
  readonly totalCount: number
  readonly onChangeKeyword: (value: string) => void
  readonly onChangeLevel: (level: 'all' | ControlPlaneLogLevel) => void
  readonly onToggleFollow: () => void
  readonly onClear: () => void
}): JSX.Element {
  return (
    <div className="px-4 py-2.5 flex flex-wrap items-center gap-2 bg-[var(--studio-surface)] studio-hairline-b shrink-0">
      <div className="relative flex items-center flex-1 min-w-[200px]">
        <Search className="w-3.5 h-3.5 text-[var(--studio-ink-muted)] absolute left-2.5 pointer-events-none" />
        <input
          type="text"
          aria-label="筛选日志关键字或 traceId"
          value={props.searchKeyword}
          onChange={(event) => props.onChangeKeyword(event.target.value)}
          placeholder="搜索日志内容、插件名或追踪标识…"
          className="studio-input pl-8"
        />
      </div>
      <select
        aria-label="日志级别过滤"
        value={props.levelFilter}
        onChange={(event) =>
          props.onChangeLevel(event.target.value as 'all' | ControlPlaneLogLevel)
        }
        className="studio-input w-auto"
      >
        {LOG_LEVEL_FILTER_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <LogsToolbarActions
        isAutoFollow={props.isAutoFollow}
        totalCount={props.totalCount}
        onToggleFollow={props.onToggleFollow}
        onClear={props.onClear}
      />
    </div>
  )
}

function VirtualLogRow(props: {
  readonly entry: ControlPlaneLogEntry
  readonly index: number
  readonly startOffsetPx: number
  readonly isExpanded: boolean
  readonly measureRef: (node: HTMLElement | null) => void
  readonly onToggleExpand: () => void
  readonly onCopy: () => void
}): JSX.Element {
  const { entry, isExpanded } = props
  const levelMeta = LOG_LEVEL_META[entry.level]
  const hasFields = entry.fields !== undefined && Object.keys(entry.fields).length > 0

  return (
    <div
      ref={props.measureRef}
      data-index={props.index}
      data-testid={`log-row-${String(entry.seq)}`}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${String(props.startOffsetPx)}px)`,
      }}
      className="studio-hairline-b bg-[var(--studio-canvas)]"
    >
      <div className="px-2 min-h-[34px] flex items-center gap-2 text-xs hover:bg-[var(--studio-surface-hover)]">
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={props.onToggleExpand}
          className="flex-1 min-w-0 py-1.5 flex items-center gap-3 text-left cursor-pointer"
        >
          {isExpanded ? (
            <ChevronDown className="w-3 h-3 shrink-0 text-[var(--studio-ink-muted)]" />
          ) : (
            <ChevronRight className="w-3 h-3 shrink-0 text-[var(--studio-ink-muted)]" />
          )}
          <span className="w-16 shrink-0 studio-mono text-[var(--studio-ink-muted)]">
            {formatLogTimestamp(entry.timestamp)}
          </span>
          <span
            className={`w-14 shrink-0 inline-flex items-center gap-1.5 font-medium ${levelMeta.textClass}`}
          >
            <LunarDiamondDot tone={levelMeta.tone} sizePx={5} />
            {levelMeta.label}
          </span>
          <span className="w-28 shrink-0 truncate text-[var(--studio-ink-secondary)]">
            {entry.plugin ?? entry.scope}
          </span>
          <span className="flex-1 truncate studio-mono text-[var(--studio-ink-primary)]">
            {entry.message}
          </span>
        </button>
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={Copy}
          aria-label={`复制日志 ${String(entry.seq)}`}
          title="复制此条日志"
          onClick={props.onCopy}
        />
      </div>
      <StudioCollapse isOpen={isExpanded}>
        <div className="px-9 pb-3 pt-1 space-y-2 text-xs">
          <pre className="whitespace-pre-wrap break-all studio-mono text-[11px] leading-relaxed text-[var(--studio-ink-primary)] bg-[var(--studio-surface)] p-2.5 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)]">
            {entry.message}
          </pre>
          {(entry.traceId !== undefined || hasFields) && (
            <div className="space-y-1 text-[11px] text-[var(--studio-ink-muted)] studio-mono">
              {entry.traceId !== undefined && <div>追踪标识: {entry.traceId}</div>}
              {hasFields && (
                <pre className="whitespace-pre-wrap break-all p-2 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)]">
                  {JSON.stringify(entry.fields, null, FIELDS_JSON_INDENT)}
                </pre>
              )}
            </div>
          )}
        </div>
      </StudioCollapse>
    </div>
  )
}

function useFilteredLogs(
  rpcClient: ControlPlaneRpcClient,
  levelFilter: 'all' | ControlPlaneLogLevel,
  searchKeyword: string,
): readonly ControlPlaneLogEntry[] {
  const liveLogs = useStudioStore((state) => state.liveLogs)
  const initialLogsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.diagnosticsLogs,
    queryFn: ({ signal }) =>
      rpcClient.call('diagnostics/logs', { limit: INITIAL_LOGS_FETCH_LIMIT }, signal),
  })
  return useMemo(() => {
    const mergedBySeq = new Map<number, ControlPlaneLogEntry>()
    for (const item of initialLogsQuery.data?.items ?? []) mergedBySeq.set(item.seq, item)
    for (const item of liveLogs) mergedBySeq.set(item.seq, item)
    const normalizedQuery = searchKeyword.trim().toLowerCase()
    return Array.from(mergedBySeq.values())
      .sort((left, right) => left.seq - right.seq)
      .filter((entry) => isMatchingLogFilters(entry, levelFilter, normalizedQuery))
  }, [initialLogsQuery.data?.items, liveLogs, levelFilter, searchKeyword])
}

function VirtualLogsViewport(props: {
  readonly logs: readonly ControlPlaneLogEntry[]
  readonly isAutoFollow: boolean
  readonly expandedSeqs: ReadonlySet<number>
  readonly onToggleExpand: (seq: number) => void
  readonly onCopyEntry: (entry: ControlPlaneLogEntry) => void
}): JSX.Element {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const virtualizer = useVirtualizer({
    count: props.logs.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => LOG_ROW_ESTIMATED_HEIGHT_PX,
    overscan: LOG_VIRTUAL_OVERSCAN,
    initialRect: { width: INITIAL_VIEWPORT_WIDTH_PX, height: INITIAL_VIEWPORT_HEIGHT_PX },
  })

  useEffect(() => {
    if (props.isAutoFollow && props.logs.length > 0) {
      virtualizer.scrollToIndex(props.logs.length - 1, { align: 'end' })
    }
  }, [props.isAutoFollow, props.logs.length, virtualizer])

  return (
    <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-4 py-2">
      <div style={{ height: `${String(virtualizer.getTotalSize())}px`, position: 'relative' }}>
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const entry = props.logs[virtualRow.index]
          if (!entry) return null
          return (
            <VirtualLogRow
              key={entry.seq}
              entry={entry}
              index={virtualRow.index}
              startOffsetPx={virtualRow.start}
              isExpanded={props.expandedSeqs.has(entry.seq)}
              measureRef={virtualizer.measureElement}
              onToggleExpand={() => props.onToggleExpand(entry.seq)}
              onCopy={() => props.onCopyEntry(entry)}
            />
          )
        })}
      </div>
    </div>
  )
}

/**
 * Virtualized Live Logs Stream smoothly rendering kernel and plugin log lines
 * with Chinese level labels, expandable multi-line details (`StudioCollapse`), and copy action.
 *
 * @param props - RPC client for initial ring-buffer hydration.
 * @returns Full-height virtualized log viewer.
 */
export function LogsPage(props: LogsPageProps): JSX.Element {
  const clearLiveLogs = useStudioStore((state) => state.clearLiveLogs)
  const toast = useStudioToast()
  const [levelFilter, setLevelFilter] = useState<'all' | ControlPlaneLogLevel>('all')
  const [searchKeyword, setSearchKeyword] = useState('')
  const [isAutoFollow, setIsAutoFollow] = useState(true)
  const [expandedSeqs, setExpandedSeqs] = useState<ReadonlySet<number>>(() => new Set())
  const filteredLogs = useFilteredLogs(props.rpcClient, levelFilter, searchKeyword)

  const handleToggleExpand = (seq: number): void => {
    setExpandedSeqs((prev) => {
      const next = new Set(prev)
      if (next.has(seq)) next.delete(seq)
      else next.add(seq)
      return next
    })
  }

  const handleCopyEntry = async (entry: ControlPlaneLogEntry): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(formatLogClipboardText(entry))
      toast({ tone: 'success', message: '已复制日志内容' })
    } catch {
      toast({ tone: 'error', message: '复制失败，请检查剪贴板权限' })
    }
  }

  return (
    <div className="h-full flex flex-col">
      <LogsFilterToolbar
        searchKeyword={searchKeyword}
        levelFilter={levelFilter}
        isAutoFollow={isAutoFollow}
        totalCount={filteredLogs.length}
        onChangeKeyword={setSearchKeyword}
        onChangeLevel={setLevelFilter}
        onToggleFollow={() => setIsAutoFollow((prev) => !prev)}
        onClear={clearLiveLogs}
      />
      <VirtualLogsViewport
        logs={filteredLogs}
        isAutoFollow={isAutoFollow}
        expandedSeqs={expandedSeqs}
        onToggleExpand={handleToggleExpand}
        onCopyEntry={(entry) => void handleCopyEntry(entry)}
      />
    </div>
  )
}
