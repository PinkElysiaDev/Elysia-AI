import type { ControlPlaneLogEntry } from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import { type JSX, useEffect, useMemo, useRef, useState } from 'react'
import { useStudioToast } from '../components/ui/index.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import { ConsoleStreamViewport } from './log-console/ConsoleStreamViewport.tsx'
import { ConsoleToolbar } from './log-console/ConsoleToolbar.tsx'
import {
  CONSOLE_ALL_FILTER_VALUE,
  computeMaxLogSeq,
  discoverLogScopes,
  EMPTY_LOG_SEQ,
  formatLogEntryAsPlainText,
  isMatchingConsoleFilters,
  type LevelFilterValue,
  mergeConsoleLogs,
  serializeLogsAsPlainText,
} from './log-console/console-stream-utils.ts'

export {
  formatConsoleTimestamp,
  formatInlineLogPayload,
  serializeLogsAsPlainText,
} from './log-console/console-stream-utils.ts'

const INITIAL_LOGS_FETCH_LIMIT = 500
const EMPTY_LOG_ENTRIES: readonly ControlPlaneLogEntry[] = []
const CLIPBOARD_COPY_FAILED_MESSAGE = '复制失败，请检查剪贴板权限'
const EMPTY_COPY_WARNING_MESSAGE = '当前没有可复制的日志'
const SINGLE_LOG_COPIED_MESSAGE = '已复制日志内容'

/** Props accepted by {@link LogsPage}. */
export interface LogsPageProps {
  /** Strongly typed RPC client fetching historical tail logs from the kernel ring buffer. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Optional callback triggered by the subtle hover inspect icon on a log line. */
  readonly onInspect?: (entry: ControlPlaneLogEntry) => void
}

async function copyConsoleText(
  text: string,
  successMessage: string,
  showToast: ReturnType<typeof useStudioToast>,
): Promise<void> {
  if (navigator.clipboard === undefined) {
    showToast({ tone: 'error', message: CLIPBOARD_COPY_FAILED_MESSAGE })
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    showToast({ tone: 'success', message: successMessage })
  } catch {
    showToast({ tone: 'error', message: CLIPBOARD_COPY_FAILED_MESSAGE })
  }
}

/**
 * Authentic terminal-style Console Stream rendering kernel and plugin log lines continuously
 * with fixed-width monospace columns, inline structured details/stacks, `clearedAtSeq` screen
 * clearing, and sticky auto-tail scrolling.
 *
 * @param props - RPC client for ring-buffer hydration and optional line inspection handler.
 * @returns Full-height virtualized console log viewer.
 */
export function LogsPage(props: LogsPageProps): JSX.Element {
  const liveLogs = useStudioStore((state) => state.liveLogs)
  const serverEpoch = useStudioStore((state) => state.serverEpoch)
  const clearLiveLogs = useStudioStore((state) => state.clearLiveLogs)
  const showToast = useStudioToast()

  const [levelFilter, setLevelFilter] = useState<LevelFilterValue>(CONSOLE_ALL_FILTER_VALUE)
  const [scopeFilter, setScopeFilter] = useState<string>(CONSOLE_ALL_FILTER_VALUE)
  const [searchKeyword, setSearchKeyword] = useState('')
  const [isWordWrap, setIsWordWrap] = useState(true)
  const [isAutoFollow, setIsAutoFollow] = useState(true)
  const [clearedAtSeq, setClearedAtSeq] = useState(EMPTY_LOG_SEQ)
  const previousEpochRef = useRef<string | null>(serverEpoch)

  useEffect(() => {
    if (serverEpoch === null) return
    if (previousEpochRef.current !== null && previousEpochRef.current !== serverEpoch) {
      setClearedAtSeq(EMPTY_LOG_SEQ)
    }
    previousEpochRef.current = serverEpoch
  }, [serverEpoch])

  const initialLogsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.diagnosticsLogs,
    queryFn: ({ signal }) =>
      props.rpcClient.call('diagnostics/logs', { limit: INITIAL_LOGS_FETCH_LIMIT }, signal),
  })

  const hydratedLogs = initialLogsQuery.data?.items ?? EMPTY_LOG_ENTRIES

  const mergedLogs = useMemo(
    () => mergeConsoleLogs(hydratedLogs, liveLogs),
    [hydratedLogs, liveLogs],
  )

  const availableScopes = useMemo(
    () => discoverLogScopes(mergedLogs, scopeFilter),
    [mergedLogs, scopeFilter],
  )

  const filteredLogs = useMemo(() => {
    const filters = {
      clearedAtSeq,
      levelFilter,
      scopeFilter,
      normalizedQuery: searchKeyword.trim().toLowerCase(),
    }
    return mergedLogs.filter((entry) => isMatchingConsoleFilters(entry, filters))
  }, [mergedLogs, clearedAtSeq, levelFilter, scopeFilter, searchKeyword])

  const handleClearConsole = (): void => {
    const maxSeq = computeMaxLogSeq(hydratedLogs, liveLogs, initialLogsQuery.data?.latestSeq)
    setClearedAtSeq((previousSeq) => Math.max(previousSeq, maxSeq))
    clearLiveLogs()
  }

  const handleCopyAll = async (): Promise<void> => {
    if (filteredLogs.length === 0) {
      showToast({ tone: 'warn', message: EMPTY_COPY_WARNING_MESSAGE })
      return
    }
    await copyConsoleText(
      serializeLogsAsPlainText(filteredLogs),
      `已复制 ${String(filteredLogs.length)} 条日志`,
      showToast,
    )
  }

  const handleCopyEntry = async (entry: ControlPlaneLogEntry): Promise<void> => {
    await copyConsoleText(formatLogEntryAsPlainText(entry), SINGLE_LOG_COPIED_MESSAGE, showToast)
  }

  return (
    <div className="h-full flex flex-col">
      <ConsoleToolbar
        searchKeyword={searchKeyword}
        levelFilter={levelFilter}
        scopeFilter={scopeFilter}
        availableScopes={availableScopes}
        isWordWrap={isWordWrap}
        isAutoFollow={isAutoFollow}
        isRefreshing={initialLogsQuery.isFetching}
        clearedAtSeq={clearedAtSeq}
        totalCount={filteredLogs.length}
        onChangeKeyword={setSearchKeyword}
        onChangeLevel={setLevelFilter}
        onChangeScope={setScopeFilter}
        onToggleWordWrap={setIsWordWrap}
        onToggleAutoFollow={setIsAutoFollow}
        onCopyAll={() => void handleCopyAll()}
        onRefresh={() => void initialLogsQuery.refetch()}
        onRestoreHistory={() => setClearedAtSeq(EMPTY_LOG_SEQ)}
        onClearConsole={handleClearConsole}
      />
      <ConsoleStreamViewport
        logs={filteredLogs}
        isWordWrap={isWordWrap}
        isAutoFollow={isAutoFollow}
        clearedAtSeq={clearedAtSeq}
        onAutoFollowChange={setIsAutoFollow}
        onCopyEntry={(entry) => void handleCopyEntry(entry)}
        onInspectEntry={props.onInspect}
      />
    </div>
  )
}
