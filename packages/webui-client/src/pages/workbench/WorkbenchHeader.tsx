import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { Info, Lock, Power, RefreshCw } from 'lucide-react'
import type { JSX } from 'react'
import { LunarDiamondDot, StudioButton } from '../../components/ui/index.ts'
import { getPluginCategoryMeta } from '../../lib/plugin-categories.ts'
import { resolveEntryStatusMeta } from './helpers.ts'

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
  const toggleTitle = detail.isProtected
    ? '核心插件不可停用'
    : activeEntry?.enabled
      ? '停用此实例'
      : '启用此实例'

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {activeEntry !== null && (
        <StudioButton
          variant={activeEntry.enabled ? 'secondary' : 'ghost'}
          size="sm"
          icon={detail.isProtected ? Lock : Power}
          isLoading={props.isToggling}
          disabled={props.isReadOnly || detail.isProtected}
          title={toggleTitle}
          onClick={props.onToggleEnabled}
        >
          {activeEntry.enabled ? '已启用' : '已停用'}
        </StudioButton>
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
 * Top identity and lifecycle action bar rendered on every plugin workbench page.
 */
export function WorkbenchHeaderBar(props: WorkbenchHeaderBarProps): JSX.Element {
  const { detail, activeEntry } = props
  const categoryMeta = getPluginCategoryMeta(detail.manifest.category)
  const CategoryIcon = categoryMeta.icon
  const statusMeta = activeEntry ? resolveEntryStatusMeta(activeEntry) : null

  return (
    <div className="px-6 py-4 bg-[var(--studio-surface)] studio-hairline-b">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] flex items-center justify-center shrink-0 overflow-hidden">
            {detail.iconDataUrl ? (
              <img src={detail.iconDataUrl} alt="" className="w-6 h-6 object-contain" />
            ) : (
              <CategoryIcon className="w-4 h-4 text-[var(--studio-accent)]" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="studio-title text-base truncate">{detail.manifest.displayName}</h2>
              {statusMeta !== null && (
                <span className="inline-flex items-center gap-1.5 text-xs text-[var(--studio-ink-secondary)]">
                  <LunarDiamondDot tone={statusMeta.tone} />
                  <span>{statusMeta.label}</span>
                </span>
              )}
              <span className="text-[11px] studio-mono text-[var(--studio-ink-faint)]">
                v{detail.version}
              </span>
            </div>
            <div className="mt-0.5 text-xs text-[var(--studio-ink-muted)] flex flex-wrap items-center gap-2">
              <span className="studio-mono text-[11px]">{detail.packageName}</span>
              {detail.description && <span>· {detail.description}</span>}
            </div>
          </div>
        </div>
        <WorkbenchHeaderActions {...props} />
      </div>
    </div>
  )
}
