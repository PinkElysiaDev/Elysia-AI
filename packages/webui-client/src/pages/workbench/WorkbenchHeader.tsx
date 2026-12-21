import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { Info, Lock, RefreshCw } from 'lucide-react'
import type { JSX } from 'react'
import {
  SeraphimWatermark,
  STUDIO_PAGE_MAX_WIDTH_CLASS,
  StudioBadge,
  StudioButton,
  StudioSwitch,
} from '../../components/ui/index.ts'
import { getPluginCategoryMeta } from '../../lib/plugin-categories.ts'
import { resolveBadgeTone, resolveEntryStatusMeta } from './helpers.ts'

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
}

function WorkbenchHeaderActions(props: WorkbenchHeaderBarProps): JSX.Element {
  const { detail, activeEntry } = props
  const canUninstall = !props.isReadOnly && detail.isInstalled && !detail.isProtected
  const isSwitchDisabled = props.isReadOnly || detail.isProtected || props.isToggling
  const toggleLabel = activeEntry?.enabled ? '已启用' : '已停用'
  const toggleTitle = detail.isProtected
    ? '核心插件不可停用'
    : activeEntry?.enabled
      ? '停用此实例'
      : '启用此实例'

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
      <StudioButton variant="ghost" size="sm" icon={RefreshCw} onClick={props.onRefresh}>
        刷新状态
      </StudioButton>
    </div>
  )
}

/**
 * Classical editorial identity and lifecycle action bar rendered at the top of every
 * plugin workbench page, aligned to {@link STUDIO_PAGE_MAX_WIDTH_CLASS}.
 */
export function WorkbenchHeaderBar(props: WorkbenchHeaderBarProps): JSX.Element {
  const { detail, activeEntry } = props
  const categoryMeta = getPluginCategoryMeta(detail.manifest.category)
  const CategoryIcon = categoryMeta.icon
  const statusMeta = activeEntry ? resolveEntryStatusMeta(activeEntry) : null

  return (
    <header className="relative overflow-hidden bg-[var(--studio-surface)] studio-hairline-b">
      <SeraphimWatermark variant="header" />
      <div className={`relative ${STUDIO_PAGE_MAX_WIDTH_CLASS} py-5`}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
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
      </div>
    </header>
  )
}
