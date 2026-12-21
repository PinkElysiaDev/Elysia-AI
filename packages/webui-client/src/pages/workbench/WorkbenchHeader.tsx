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
const TOGGLE_PILL_CLASS =
  'inline-flex items-center gap-2 px-2.5 h-8 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]/80'
const PLUGIN_ICON_FRAME_CLASS =
  'w-10 h-10 rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] flex items-center justify-center shrink-0 overflow-hidden shadow-[var(--studio-shadow-key)]'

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

function EntryEnableToggle(props: {
  readonly isEnabled: boolean
  readonly isProtected: boolean
  readonly isDisabled: boolean
  readonly onToggleEnabled: () => void
}): JSX.Element {
  const toggleLabel = props.isEnabled ? '已启用' : '已停用'
  const toggleTitle = resolveToggleTitle(props.isProtected, props.isEnabled)
  return (
    <div title={toggleTitle} className={TOGGLE_PILL_CLASS}>
      <StudioSwitch
        size="sm"
        ariaLabel={toggleLabel}
        isChecked={props.isEnabled}
        disabled={props.isDisabled}
        onCheckedChange={props.onToggleEnabled}
      />
      <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--studio-ink-secondary)]">
        {props.isProtected && <Lock className="w-3 h-3 text-[var(--studio-ink-muted)]" />}
        <span>{toggleLabel}</span>
      </span>
    </div>
  )
}

function WorkbenchHeaderActions(props: WorkbenchHeaderBarProps): JSX.Element {
  const { detail, activeEntry } = props
  const canUninstall = !props.isReadOnly && detail.isInstalled && !detail.isProtected
  const isSwitchDisabled = props.isReadOnly || detail.isProtected || props.isToggling

  return (
    <div className="flex flex-wrap items-center gap-2 shrink-0">
      {activeEntry !== null && (
        <EntryEnableToggle
          isEnabled={activeEntry.enabled}
          isProtected={detail.isProtected}
          isDisabled={isSwitchDisabled}
          onToggleEnabled={props.onToggleEnabled}
        />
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
  const statusMeta = activeEntry !== null ? resolveEntryStatusMeta(activeEntry) : null
  const hasDistinctPackageName = detail.packageName !== detail.manifest.displayName
  const trimmedDescription = detail.description?.trim() ?? ''

  return (
    <header className={`${STUDIO_PAGE_MAX_WIDTH_CLASS} pt-6 pb-0`}>
      <div
        className={`flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${
          hasTabStrip ? 'pb-4' : 'pb-5 studio-hairline-b'
        }`}
      >
        <div className="flex items-center gap-3.5 min-w-0">
          <div className={PLUGIN_ICON_FRAME_CLASS}>
            {detail.iconDataUrl ? (
              <img src={detail.iconDataUrl} alt="" className="w-6 h-6 object-contain" />
            ) : (
              <CategoryIcon className="w-4 h-4 text-[var(--studio-accent)]" />
            )}
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h1 className="studio-display-title text-xl leading-tight truncate">
                {detail.manifest.displayName}
              </h1>
              {hasDistinctPackageName && (
                <span className="studio-mono text-xs text-[var(--studio-ink-muted)] truncate">
                  {detail.packageName}
                </span>
              )}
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
            {trimmedDescription.length > 0 && (
              <p className="text-xs leading-relaxed text-[var(--studio-ink-muted)]">
                {trimmedDescription}
              </p>
            )}
          </div>
        </div>
        <WorkbenchHeaderActions {...props} />
      </div>
      {hasTabStrip && tabStrip}
    </header>
  )
}
