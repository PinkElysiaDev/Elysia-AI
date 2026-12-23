import type { ControlPlaneInstalledPluginSummary } from '@elysia-ai/webui/contracts'
import { Lock, Power, Settings } from 'lucide-react'
import type { JSX } from 'react'
import { getPluginCategoryMeta } from '../../lib/plugin-categories.ts'
import { resolvePluginIcon } from '../../lib/plugin-icons.tsx'
import { LunarDiamondDot, type LunarTone, StudioButton } from '../ui/index.ts'

const CONFIGURE_BUTTON_LABEL = '配置'

interface PluginStatusSummary {
  readonly label: string
  readonly tone: LunarTone
}

function summarizePluginStatus(item: ControlPlaneInstalledPluginSummary): PluginStatusSummary {
  if (!item.isInstalled) {
    return { label: '未安装', tone: 'danger' }
  }
  if (item.entries.length === 0) {
    return { label: '未配置', tone: 'idle' }
  }
  if (item.entries.some((entry) => entry.status === 'failed')) {
    return { label: '运行故障', tone: 'danger' }
  }
  const activeCount = item.entries.filter((entry) => entry.status === 'active').length
  if (activeCount > 0) {
    return {
      label:
        item.entries.length > 1
          ? `运行中 (${String(activeCount)}/${String(item.entries.length)})`
          : '运行中',
      tone: 'ok',
    }
  }
  if (item.entries.some((entry) => entry.enabled)) {
    return { label: '等待依赖', tone: 'warn' }
  }
  return { label: '已停用', tone: 'idle' }
}

function PluginCardFooterLeft(props: {
  readonly item: ControlPlaneInstalledPluginSummary
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly onQuickToggle: (entryId: string, enabled: boolean) => void
}): JSX.Element {
  const { item } = props
  const singleEntry = item.entries.length === 1 ? item.entries[0] : undefined
  if (!props.isReadOnly && !item.isProtected && singleEntry !== undefined) {
    return (
      <StudioButton
        variant={singleEntry.enabled ? 'secondary' : 'ghost'}
        size="xs"
        icon={Power}
        disabled={props.isToggling}
        onClick={(event) => {
          event.stopPropagation()
          props.onQuickToggle(singleEntry.id, !singleEntry.enabled)
        }}
        className={
          singleEntry.enabled
            ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
            : undefined
        }
      >
        {singleEntry.enabled ? '已启用' : '已停用'}
      </StudioButton>
    )
  }
  if (item.isProtected) {
    return <span className="text-[11px] text-[var(--studio-ink-faint)]">系统常驻</span>
  }
  return (
    <span className="text-[11px] text-[var(--studio-ink-faint)]">
      {item.entries.length > 1 ? `${String(item.entries.length)} 个实例` : '未启用'}
    </span>
  )
}

/** Props accepted by {@link PluginCatalogCard}. */
export interface PluginCatalogCardProps {
  readonly item: ControlPlaneInstalledPluginSummary
  readonly isReadOnly: boolean
  readonly isToggling: boolean
  readonly onOpenPage: () => void
  readonly onQuickToggle: (entryId: string, enabled: boolean) => void
}

/**
 * Interactive crystal card for an installed or configured plugin.
 * Clicking anywhere on the card (or pressing Enter/Space) opens the plugin workbench,
 * while the inline toggle control stops propagation.
 */
export function PluginCatalogCard(props: PluginCatalogCardProps): JSX.Element {
  const { item } = props
  const categoryMeta = getPluginCategoryMeta(item.manifest.category)
  const PluginIcon = resolvePluginIcon(item.packageName, item.manifest.category)
  const status = summarizePluginStatus(item)

  return (
    <div
      data-plugin-card={item.packageName}
      className="studio-crystal studio-crystal-interactive relative p-4 flex flex-col justify-between gap-3 text-left cursor-pointer"
    >
      <button
        type="button"
        aria-label={`打开 ${item.manifest.displayName}`}
        onClick={props.onOpenPage}
        className="absolute inset-0 rounded-[var(--studio-radius-md)] cursor-pointer"
      />

      <div className="relative z-10 pointer-events-none space-y-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-[var(--studio-radius-sm)] bg-[var(--studio-surface-subtle)] flex items-center justify-center shrink-0 overflow-hidden">
              {item.iconDataUrl ? (
                <img src={item.iconDataUrl} alt="" className="w-6 h-6 object-contain" />
              ) : (
                <PluginIcon className="w-4 h-4 text-[var(--studio-accent)]" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="text-sm font-semibold text-[var(--studio-ink-primary)] truncate">
                  {item.manifest.displayName}
                </h3>
                {item.isProtected && (
                  <Lock
                    className="w-3 h-3 text-[var(--studio-ink-faint)] shrink-0"
                    aria-label="核心保护插件"
                  />
                )}
              </div>
              <div className="text-[11px] text-[var(--studio-ink-faint)] truncate">
                {categoryMeta.shortLabel}
              </div>
            </div>
          </div>

          <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--studio-ink-secondary)] shrink-0 pt-0.5">
            <LunarDiamondDot tone={status.tone} />
            <span>{status.label}</span>
          </span>
        </div>

        {item.description.trim().length > 0 && (
          <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)] line-clamp-2">
            {item.description}
          </p>
        )}
      </div>

      <div className="relative z-10 pointer-events-none flex items-center justify-between gap-2 pt-2.5 studio-hairline-t">
        <div className="pointer-events-auto">
          <PluginCardFooterLeft
            item={item}
            isReadOnly={props.isReadOnly}
            isToggling={props.isToggling}
            onQuickToggle={props.onQuickToggle}
          />
        </div>

        <StudioButton
          variant="primary"
          size="xs"
          icon={Settings}
          className="pointer-events-auto"
          onClick={(event) => {
            event.stopPropagation()
            props.onOpenPage()
          }}
        >
          {CONFIGURE_BUTTON_LABEL}
        </StudioButton>
      </div>
    </div>
  )
}
