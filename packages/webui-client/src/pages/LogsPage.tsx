import type { ControlPlaneLogEntry, ControlPlaneLogLevel } from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Pause, Play, Search, Trash2 } from 'lucide-react'
import { type JSX, useEffect, useMemo, useRef, useState } from 'react'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'

const LOG_ROW_ESTIMATED_HEIGHT_PX = 30
const LOG_VIRTUAL_OVERSCAN = 12
const INITIAL_LOGS_FETCH_LIMIT = 500
const TIME_SLICE_LENGTH = 8

const LOG_LEVEL_OPTIONS: readonly ('all' | ControlPlaneLogLevel)[] = [
  'all',
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
]

/** Props accepted by `LogsPage`. */
export interface LogsPageProps {
  /** Strongly typed RPC client fetching historical tail logs from kernel ring buffer. */
  readonly rpcClient: ControlPlaneRpcClient
}

function getLogLevelClass(level: ControlPlaneLogLevel): string {
  if (level === 'error' || level === 'fatal') return 'text-[var(--studio-danger)]'
  if (level === 'warn') return 'text-[var(--studio-warn)]'
  if (level === 'info') return 'text-[var(--studio-info)]'
  return 'text-[var(--studio-ink-muted)]'
}

function formatLogTimestamp(timestamp: number): string {
  return new Date(timestamp).toTimeString().slice(0, TIME_SLICE_LENGTH)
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
      <button
        type="button"
        onClick={props.onToggleFollow}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        {props.isAutoFollow ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
        {props.isAutoFollow ? '暂停跟随' : '恢复跟随'}
      </button>
      <button
        type="button"
        onClick={props.onClear}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-[var(--studio-hairline)] rounded hover:bg-[var(--studio-surface-hover)] cursor-pointer"
      >
        <Trash2 className="w-3 h-3" />
        清空实时流
      </button>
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
      <div className="flex items-center gap-1.5 flex-1 min-w-[200px] px-2.5 py-1 border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]">
        <Search className="w-3.5 h-3.5 text-[var(--studio-ink-muted)]" />
        <input
          type="text"
          aria-label="筛选日志关键字或 traceId"
          value={props.searchKeyword}
          onChange={(event) => props.onChangeKeyword(event.target.value)}
          placeholder="过滤消息、插件名或 traceId..."
          className="w-full bg-transparent text-xs outline-none"
        />
      </div>
      <select
        aria-label="日志级别过滤"
        value={props.levelFilter}
        onChange={(event) =>
          props.onChangeLevel(event.target.value as 'all' | ControlPlaneLogLevel)
        }
        className="px-2 py-1 text-xs studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
      >
        {LOG_LEVEL_OPTIONS.map((level) => (
          <option key={level} value={level}>
            level: {level}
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
  readonly startOffsetPx: number
  readonly onInspect: () => void
}): JSX.Element {
  const { entry } = props
  return (
    <button
      type="button"
      onClick={props.onInspect}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: `${LOG_ROW_ESTIMATED_HEIGHT_PX}px`,
        transform: `translateY(${props.startOffsetPx}px)`,
      }}
      className="px-2 flex items-center gap-3 text-left text-xs studio-mono hover:bg-[var(--studio-surface-hover)] studio-hairline-b cursor-pointer"
    >
      <span className="w-16 shrink-0 text-[var(--studio-ink-muted)]">
        {formatLogTimestamp(entry.timestamp)}
      </span>
      <span className={`w-12 shrink-0 uppercase font-semibold ${getLogLevelClass(entry.level)}`}>
        {entry.level}
      </span>
      <span className="w-28 shrink-0 truncate text-[var(--studio-ink-secondary)]">
        {entry.plugin ?? entry.scope}
      </span>
      <span className="flex-1 truncate text-[var(--studio-ink-primary)]">{entry.message}</span>
    </button>
  )
}

function buildLogInspectorRecord(entry: ControlPlaneLogEntry) {
  return {
    title: `Log #${entry.seq}`,
    subtitle: entry.scope,
    fields: {
      level: entry.level,
      plugin: entry.plugin ?? 'kernel',
      traceId: entry.traceId ?? '—',
      message: entry.message,
      fields: entry.fields ?? {},
    },
  }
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
  readonly onInspect: (entry: ControlPlaneLogEntry) => void
}): JSX.Element {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const virtualizer = useVirtualizer({
    count: props.logs.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => LOG_ROW_ESTIMATED_HEIGHT_PX,
    overscan: LOG_VIRTUAL_OVERSCAN,
  })

  useEffect(() => {
    if (props.isAutoFollow && props.logs.length > 0) {
      virtualizer.scrollToIndex(props.logs.length - 1, { align: 'end' })
    }
  }, [props.isAutoFollow, props.logs.length, virtualizer])

  return (
    <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-4 py-2">
      <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}>
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const entry = props.logs[virtualRow.index]
          if (!entry) return null
          return (
            <VirtualLogRow
              key={entry.seq}
              entry={entry}
              startOffsetPx={virtualRow.start}
              onInspect={() => props.onInspect(entry)}
            />
          )
        })}
      </div>
    </div>
  )
}

/**
 * View 4: Virtualized Live Logs Stream (`@tanstack/react-virtual`) smoothly rendering
 * 10,000+ redacted kernel log lines with instant level/plugin/traceId filtering.
 *
 * @param props - RPC client for initial ring-buffer hydration.
 * @returns Full-height virtualized log viewer.
 */
export function LogsPage(props: LogsPageProps): JSX.Element {
  const clearLiveLogs = useStudioStore((state) => state.clearLiveLogs)
  const openInspector = useStudioStore((state) => state.openInspector)
  const [levelFilter, setLevelFilter] = useState<'all' | ControlPlaneLogLevel>('all')
  const [searchKeyword, setSearchKeyword] = useState('')
  const [isAutoFollow, setIsAutoFollow] = useState(true)
  const filteredLogs = useFilteredLogs(props.rpcClient, levelFilter, searchKeyword)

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
        onInspect={(entry) => openInspector(buildLogInspectorRecord(entry))}
      />
    </div>
  )
}
