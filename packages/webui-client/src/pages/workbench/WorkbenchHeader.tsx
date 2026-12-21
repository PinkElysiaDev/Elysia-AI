import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { Info, Lock, RefreshCw } from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import {
  STUDIO_PAGE_MAX_WIDTH_CLASS,
  StudioBadge,
  StudioButton,
  StudioSwitch,
} from '../../components/ui/index.ts'
import { getPluginCategoryMeta } from '../../lib/plugin-categories.ts'
import { resolveBadgeTone, resolveEntryStatusMeta } from './helpers.ts'

const STATUS_REFRESH_LABEL = '刷新状态'

function resolveToggleTitle(isProtected: boolean, isEnabled: boolean): string {
  if (isProtected) return '核心插件不可停用'
  return isEnabled ? '停用此实例' : '启用此实例'
}

/** Props accepted by {@link WorkbenchHeaderBar}. */
export interface WorkbenchHeaderBarProps {
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly isReloading: boolean
  readonly onRefresh: () => void
  readonly onToggleEnabled: () => void
  readonly onReload: () => void
  readonly onOpenRuntimeInfo: () => void
  readonly onRequestUninstall: () => void
  /** Optional tab strip merged into this single header region to avoid stacked topbars. */
  readonly tabStrip?: ReactNode
}

function WorkbenchHeaderActions(props: WorkbenchHeaderBarProps): JSX.Element {
  const { detail, activeEntry } = props
  const canUninstall = !props.isReadOnly && detail.isInstalled && !detail.isProtected
  const isSwitchDisabled = props.isReadOnly || detail.isProtected || props.isToggling
  const toggleLabel = activeEntry?.enabled ? '已启用' : '已停用'
  const toggleTitle = resolveToggleTitle(detail.isProtected, Boolean(activeEntry?.enabled))

  return (
    <div className="flex flex-wrap items-center gap-2 shrink-0">
      {activeEntry !== null && (
        <div
          title={toggleTitle}
          className="inline-flex items-center gap-2 px-2.5 h-8 rounded-full border border-[var(--studio-hairline)] bg-[var(--studio-surface)]/80"
        >
          <StudioSwitch
            size="sm"
            ariaLabel={toggleLabel}
            isChecked={activeEntry.enabled}
            disabled={isSwitchDisabled}
            onCheckedChange={props.onToggleEnabled}
          />
          <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--studio-ink-secondary)]">
            {detail.isProtected && <Lock className="w-3 h-3 text-[var(--studio-ink-muted)]" />}
            <span>{toggleLabel}</span>
          </span>
        </div>
      )}
      {activeEntry !== null && !props.isReadOnly && (
        <StudioButton
          variant="secondary"
          size="sm"
          icon={RefreshCw}
          isLoading={props.isReloading}
          onClick={props.onReload}
        >
          重载
        </StudioButton>
      )}
      <StudioButton variant="ghost" size="sm" icon={Info} onClick={props.onOpenRuntimeInfo}>
        运行信息
      </StudioButton>
      {canUninstall && (
        <StudioButton variant="danger-ghost" size="sm" onClick={props.onRequestUninstall}>
          卸载插件包
        </StudioButton>
      )}
      <StudioButton
        variant="ghost"
        size="sm"
        isIconOnly
        icon={RefreshCw}
        aria-label={STATUS_REFRESH_LABEL}
        title={STATUS_REFRESH_LABEL}
        onClick={props.onRefresh}
      />
    </div>
  )
}

/**
 * Transparent canvas identity and lifecycle action header rendered at the top of every
 * plugin workbench page, optionally hosting the tab strip with a single bottom hairline.
 */
export function WorkbenchHeaderBar(props: WorkbenchHeaderBarProps): JSX.Element {
  const { detail, activeEntry, tabStrip } = props
  const hasTabStrip = tabStrip !== undefined && tabStrip !== null
  const categoryMeta = getPluginCategoryMeta(detail.manifest.category)
  const CategoryIcon = categoryMeta.icon
  const statusMeta = activeEntry ? resolveEntryStatusMeta(activeEntry) : null

  return (
    <header className={`${STUDIO_PAGE_MAX_WIDTH_CLASS} pt-6 pb-0`}>
      <div
        className={`flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${
          hasTabStrip ? 'pb-4' : 'pb-5 studio-hairline-b'
        }`}
      >
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-10 h-10 rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] flex items-center justify-center shrink-0 overflow-hidden shadow-[var(--studio-shadow-key)]">
            {detail.iconDataUrl ? (
              <img src={detail.iconDataUrl} alt="" className="w-6 h-6 object-contain" />
            ) : (
              <CategoryIcon className="w-4 h-4 text-[var(--studio-accent)]" />
            )}
          </div>
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="studio-display-title text-xl leading-tight truncate">
                {detail.manifest.displayName}
              </h1>
              {statusMeta !== null ? (
                <StudioBadge
                  tone={resolveBadgeTone(statusMeta.tone)}
                  hasDot
                  isBreathing={statusMeta.tone === 'ok'}
                >
                  {statusMeta.label}
                </StudioBadge>
              ) : (
                <StudioBadge tone="neutral" hasDot>
                  未创建
                </StudioBadge>
              )}
              <span className="text-[11px] studio-mono text-[var(--studio-ink-faint)]">
                v{detail.version}
              </span>
            </div>
            <div className="text-xs text-[var(--studio-ink-muted)] flex flex-wrap items-center gap-2">
              <span className="studio-mono text-[11px]">{detail.packageName}</span>
              {detail.description && <span>· {detail.description}</span>}
            </div>
          </div>
        </div>
        <WorkbenchHeaderActions {...props} />
      </div>
      {hasTabStrip && tabStrip}
    </header>
  )
}
