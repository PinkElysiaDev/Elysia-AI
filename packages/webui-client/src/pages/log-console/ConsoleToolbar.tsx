import { Copy, History, RefreshCw, Search, Terminal, Trash2 } from 'lucide-react'
import type { JSX } from 'react'
import {
  StudioButton,
  StudioCheckbox,
  StudioInput,
  StudioSelect,
} from '../../components/ui/index.ts'
import {
  CONSOLE_ALL_FILTER_VALUE,
  CONSOLE_LEVEL_FILTER_OPTIONS,
  EMPTY_LOG_SEQ,
  type LevelFilterValue,
} from './console-stream-utils.ts'

/** Props accepted by {@link ConsoleToolbar}. */
export interface ConsoleToolbarProps {
  readonly searchKeyword: string
  readonly levelFilter: LevelFilterValue
  readonly scopeFilter: string
  readonly availableScopes: readonly string[]
  readonly isWordWrap: boolean
  readonly isAutoFollow: boolean
  readonly isRefreshing: boolean
  readonly clearedAtSeq: number
  readonly totalCount: number
  readonly onChangeKeyword: (value: string) => void
  readonly onChangeLevel: (level: LevelFilterValue) => void
  readonly onChangeScope: (scope: string) => void
  readonly onToggleWordWrap: (isEnabled: boolean) => void
  readonly onToggleAutoFollow: (isEnabled: boolean) => void
  readonly onCopyAll: () => void
  readonly onRefresh: () => void
  readonly onRestoreHistory: () => void
  readonly onClearConsole: () => void
}

/**
 * Filter, display-toggle, and stream-action toolbar rendered above the console viewport.
 *
 * @param props - Filter controls, stream status counts, and toolbar action handlers.
 * @returns Sticky top control bar for the console log stream.
 */
export function ConsoleToolbar(props: ConsoleToolbarProps): JSX.Element {
  const isScreenCleared = props.clearedAtSeq > EMPTY_LOG_SEQ

  return (
    <div className="px-4 py-2.5 flex flex-col gap-2 bg-[var(--studio-surface)] studio-hairline-b shrink-0">
      <div className="flex flex-wrap items-center gap-2">
        <StudioSelect
          size="sm"
          aria-label="日志级别过滤"
          value={props.levelFilter}
          wrapperClassName="w-36 shrink-0"
          onChange={(event) => props.onChangeLevel(event.target.value as LevelFilterValue)}
        >
          {CONSOLE_LEVEL_FILTER_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </StudioSelect>
        <StudioSelect
          size="sm"
          aria-label="模块筛选"
          value={props.scopeFilter}
          wrapperClassName="w-40 shrink-0"
          onChange={(event) => props.onChangeScope(event.target.value)}
        >
          <option value={CONSOLE_ALL_FILTER_VALUE}>全部模块</option>
          {props.availableScopes.map((scope) => (
            <option key={scope} value={scope}>
              {scope}
            </option>
          ))}
        </StudioSelect>
        <StudioInput
          type="text"
          icon={Search}
          aria-label="筛选日志关键字或 traceId"
          value={props.searchKeyword}
          onChange={(event) => props.onChangeKeyword(event.target.value)}
          placeholder="搜索日志内容、模块或 traceId…"
          wrapperClassName="flex-1 min-w-[200px]"
          className="h-8 text-xs"
        />
        <div className="flex items-center gap-3 px-1 shrink-0">
          <StudioCheckbox
            isChecked={props.isWordWrap}
            onCheckedChange={props.onToggleWordWrap}
            label={
              <span className="text-xs font-normal text-[var(--studio-ink-secondary)]">
                自动换行
              </span>
            }
          />
          <StudioCheckbox
            isChecked={props.isAutoFollow}
            onCheckedChange={props.onToggleAutoFollow}
            label={
              <span className="text-xs font-normal text-[var(--studio-ink-secondary)]">
                自动追尾
              </span>
            }
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[11px] studio-mono text-[var(--studio-ink-muted)]">
          <Terminal className="w-3.5 h-3.5 text-[var(--studio-selenite)]" />
          <span>{props.totalCount} 条</span>
          {isScreenCleared && (
            <span className="px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)]">
              已清屏 · 仅显示 #{props.clearedAtSeq} 之后的新日志
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <StudioButton variant="secondary" size="xs" icon={Copy} onClick={props.onCopyAll}>
            复制输出
          </StudioButton>
          <StudioButton
            variant="secondary"
            size="xs"
            icon={RefreshCw}
            isLoading={props.isRefreshing}
            onClick={props.onRefresh}
          >
            刷新
          </StudioButton>
          {isScreenCleared && (
            <StudioButton
              variant="secondary"
              size="xs"
              icon={History}
              onClick={props.onRestoreHistory}
            >
              恢复历史
            </StudioButton>
          )}
          <StudioButton variant="secondary" size="xs" icon={Trash2} onClick={props.onClearConsole}>
            清屏
          </StudioButton>
        </div>
      </div>
    </div>
  )
}
