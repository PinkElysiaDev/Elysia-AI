import type {
  ControlPlaneConfigPatchResult,
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import {
  AlertTriangle,
  Code2,
  Copy,
  Eye,
  Plus,
  Power,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { type JSX, type RefObject, useId } from 'react'
import { StudioTooltip } from '../../components/StudioShell.tsx'
import {
  LunarDiamondDot,
  StudioBadge,
  StudioButton,
  StudioInput,
  StudioSectionCard,
} from '../../components/ui/index.ts'
import { resolveEntryStatusMeta, resolveImpactLevelLabel } from './helpers.ts'

const PENDING_DRAFT_BADGE_LABEL = '待创建实例'
const CREATE_AND_ENABLE_LABEL = '创建并启用'
const SAVE_DRAFT_LABEL = '保存草稿'
const PENDING_DRAFT_CHIP_CLASS =
  'inline-flex h-8 items-center gap-1.5 px-2.5 rounded-[var(--studio-radius-sm)] border border-[var(--studio-gilt-border)] bg-[var(--studio-gilt-soft)] text-xs font-medium text-[var(--studio-gilt)] shrink-0 whitespace-nowrap'
const EDIT_SOURCE_LABEL = '编辑源码'
const NEW_INSTANCE_ID_ARIA_LABEL = '新实例 ID'
const IMPACT_BANNER_BASE_CLASS =
  'px-4 py-2.5 rounded-[var(--studio-radius-md)] border text-xs flex flex-wrap items-center justify-between gap-3'
const IMPACT_RESTART_TONE_CLASS =
  'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
const IMPACT_HOT_TONE_CLASS =
  'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
const SELECTED_INSTANCE_BUTTON_CLASS =
  'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const INSTANCE_FORM_CLASS =
  'studio-crystal p-3 border-[var(--studio-accent-border)] flex flex-wrap items-center gap-2'
const DIAGNOSTIC_ALERT_CLASS =
  'p-3.5 rounded-[var(--studio-radius-md)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)] flex items-start gap-2.5'

function ReturnToFormButton(props: { readonly onClick: () => void }): JSX.Element {
  return (
    <StudioButton variant="ghost" size="sm" icon={SlidersHorizontal} onClick={props.onClick}>
      返回表单
    </StudioButton>
  )
}

function EditSourceIconButton(props: { readonly onClick: () => void }): JSX.Element {
  return (
    <StudioTooltip label={EDIT_SOURCE_LABEL} side="bottom">
      <StudioButton
        variant="secondary"
        size="sm"
        isIconOnly
        icon={Code2}
        aria-label={EDIT_SOURCE_LABEL}
        onClick={props.onClick}
      />
    </StudioTooltip>
  )
}

/** Empty-state card rendered for unconfigured plugins that have neither a schema nor custom UI. */
export function ZeroConfigEmptyCard(props: {
  readonly displayName: string
  readonly draftEntryId: string
  readonly isReadOnly: boolean
  readonly isCreating: boolean
  readonly onDraftEntryIdChange: (nextId: string) => void
  readonly onCreate: (entryId: string, shouldEnable: boolean) => void
}): JSX.Element {
  const trimmedId = props.draftEntryId.trim()
  return (
    <StudioSectionCard
      title="尚未添加配置实例"
      subtitle={`「${props.displayName}」已安装且无需额外配置项，创建实例后即可启用运行。`}
      actions={<StudioBadge tone="gilt">{PENDING_DRAFT_BADGE_LABEL}</StudioBadge>}
      bodyClassName="p-5"
    >
      {props.isReadOnly ? (
        <p className="text-xs text-[var(--studio-ink-muted)]">当前为只读视图，无法创建实例。</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2.5">
          <StudioInput
            type="text"
            isMono
            aria-label={NEW_INSTANCE_ID_ARIA_LABEL}
            value={props.draftEntryId}
            onChange={(event) => props.onDraftEntryIdChange(event.target.value)}
            placeholder="输入实例 ID（如 demo）"
            className="w-56"
          />
          <StudioButton
            variant="secondary"
            size="md"
            icon={Save}
            disabled={trimmedId.length === 0 || props.isCreating}
            onClick={() => props.onCreate(trimmedId, false)}
          >
            创建草稿
          </StudioButton>
          <StudioButton
            variant="crest"
            size="md"
            icon={Plus}
            isLoading={props.isCreating}
            disabled={trimmedId.length === 0}
            onClick={() => props.onCreate(trimmedId, true)}
          >
            {CREATE_AND_ENABLE_LABEL}
          </StudioButton>
        </div>
      )}
    </StudioSectionCard>
  )
}

/** Top creation toolbar rendered above the immediate schema editor for unconfigured plugins. */
export function DraftCreationToolbar(props: {
  readonly draftEntryId: string
  readonly isJsonSourceOpen: boolean
  readonly isReadOnly: boolean
  readonly hasJsonError: boolean
  readonly isCreating: boolean
  readonly toolbarRef?: RefObject<HTMLDivElement | null>
  readonly onDraftEntryIdChange: (nextId: string) => void
  readonly onOpenJsonSource: () => void
  readonly onReturnToForm: () => void
  readonly onCreateDraft: () => void
  readonly onCreateAndEnable: () => void
}): JSX.Element {
  const draftIdInputId = useId()
  const isSubmitDisabled =
    props.draftEntryId.trim().length === 0 || props.hasJsonError || props.isCreating
  return (
    <div
      ref={props.toolbarRef}
      data-testid="plugin-draft-creation-bar"
      className="studio-crystal px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex flex-wrap items-center gap-2.5 min-w-0">
        <span className={PENDING_DRAFT_CHIP_CLASS}>{PENDING_DRAFT_BADGE_LABEL}</span>
        <div className="inline-flex items-center gap-2 text-xs text-[var(--studio-ink-secondary)]">
          <label htmlFor={draftIdInputId} className="shrink-0">
            实例 ID
          </label>
          <StudioInput
            id={draftIdInputId}
            type="text"
            size="sm"
            isMono
            aria-label={NEW_INSTANCE_ID_ARIA_LABEL}
            disabled={props.isReadOnly}
            value={props.draftEntryId}
            onChange={(event) => props.onDraftEntryIdChange(event.target.value)}
            placeholder="输入实例 ID（如 onebot）"
            className="w-48"
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        {props.isJsonSourceOpen ? (
          <ReturnToFormButton onClick={props.onReturnToForm} />
        ) : (
          <EditSourceIconButton onClick={props.onOpenJsonSource} />
        )}
        {!props.isReadOnly && (
          <>
            <StudioButton
              variant="secondary"
              size="sm"
              icon={Save}
              disabled={isSubmitDisabled}
              onClick={props.onCreateDraft}
            >
              {SAVE_DRAFT_LABEL}
            </StudioButton>
            <StudioButton
              variant="crest"
              size="sm"
              icon={Power}
              isLoading={props.isCreating}
              disabled={isSubmitDisabled}
              onClick={props.onCreateAndEnable}
            >
              {CREATE_AND_ENABLE_LABEL}
            </StudioButton>
          </>
        )}
      </div>
    </div>
  )
}

/** Dry-run or post-save impact banner showing reload tier, changed pointers, and optional L2 restart trigger. */
export function PreviewImpactBanner(props: {
  readonly preview: ControlPlaneConfigPatchResult
  readonly onRequestRestart?: () => void
  readonly isRestarting?: boolean
  readonly isApplied?: boolean
}): JSX.Element {
  const { preview } = props
  const toneClass = preview.restartRequired ? IMPACT_RESTART_TONE_CLASS : IMPACT_HOT_TONE_CLASS
  const levelLabel = resolveImpactLevelLabel(preview.level)

  return (
    <div
      role="status"
      data-testid="plugin-config-impact-banner"
      className={`${IMPACT_BANNER_BASE_CLASS} ${toneClass}`}
    >
      <div className="space-y-0.5">
        <div className="font-semibold flex items-center gap-2">
          <span>
            {props.isApplied ? '保存后的影响（已应用）' : '保存后的影响'} · {levelLabel}
          </span>
        </div>
        <div className="opacity-85 studio-mono text-[11px]">
          变更项：
          {preview.changedPointers.length > 0 ? preview.changedPointers.join(', ') : '无变更'}
          {preview.affectedEntryIds.length > 0
            ? ` · 受影响实例：${preview.affectedEntryIds.join(', ')}`
            : ''}
        </div>
      </div>
      {props.isApplied && preview.restartRequired && props.onRequestRestart && (
        <StudioButton
          variant="secondary"
          size="xs"
          icon={RotateCcw}
          isLoading={props.isRestarting}
          onClick={props.onRequestRestart}
        >
          {props.isRestarting ? '正在重启…' : '立即重启服务'}
        </StudioButton>
      )}
    </div>
  )
}

/** Instance switcher bar with create, clone, and delete controls for reusable plugins. */
export function InstanceSelectorBar(props: {
  readonly detail: PluginsGetDetailOutput
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly isReadOnly: boolean
  readonly onSelectEntry: (entryId: string) => void
  readonly onOpenCreate: () => void
  readonly onOpenClone: () => void
  readonly onRequestDelete: () => void
}): JSX.Element {
  const canManageReusableEntries = props.detail.manifest.reusable && !props.isReadOnly
  const canDeleteActiveEntry =
    props.activeEntry !== null && !props.isReadOnly && !props.detail.isProtected

  return (
    <div className="studio-crystal flex flex-wrap items-center justify-between gap-3 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {props.entries.map((entry) => {
          const isSelected = entry.id === props.activeEntry?.id
          const statusMeta = resolveEntryStatusMeta(entry)
          return (
            <StudioButton
              key={entry.id}
              variant={isSelected ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => props.onSelectEntry(entry.id)}
              className={isSelected ? SELECTED_INSTANCE_BUTTON_CLASS : undefined}
            >
              <LunarDiamondDot tone={statusMeta.tone} />
              <span className="studio-mono">{entry.id}</span>
            </StudioButton>
          )
        })}
        {canManageReusableEntries && (
          <>
            <StudioButton variant="secondary" size="sm" icon={Plus} onClick={props.onOpenCreate}>
              新增实例
            </StudioButton>
            <StudioButton variant="secondary" size="sm" icon={Copy} onClick={props.onOpenClone}>
              克隆
            </StudioButton>
          </>
        )}
      </div>
      {canDeleteActiveEntry && (
        <StudioButton
          variant="danger-ghost"
          size="sm"
          icon={Trash2}
          onClick={props.onRequestDelete}
        >
          删除实例
        </StudioButton>
      )}
    </div>
  )
}

/** Action bar above the active entry editor providing JSON source toggle, preview, and save controls. */
export function ConfigActionToolbar(props: {
  readonly isEntryEnabled: boolean
  readonly isJsonSourceOpen: boolean
  readonly isReadOnly: boolean
  readonly isDirty: boolean
  readonly hasJsonError: boolean
  readonly isSaving: boolean
  readonly toolbarRef?: RefObject<HTMLDivElement | null>
  readonly onOpenJsonSource: () => void
  readonly onReturnToForm: () => void
  readonly onPreviewImpact: () => void
  readonly onSave: () => void
  readonly onSaveAndEnable: () => void
}): JSX.Element {
  const isDirtyActionDisabled = !props.isDirty || props.hasJsonError || props.isSaving
  return (
    <div ref={props.toolbarRef} className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        {props.isJsonSourceOpen && <ReturnToFormButton onClick={props.onReturnToForm} />}
        {!props.isEntryEnabled && (
          <StudioBadge tone="neutral" hasDot>
            当前为已停用草稿，填写配置后点击「保存并启用」即可启动
          </StudioBadge>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!props.isJsonSourceOpen && <EditSourceIconButton onClick={props.onOpenJsonSource} />}
        {!props.isReadOnly && (
          <>
            <StudioButton
              variant="secondary"
              size="sm"
              icon={Eye}
              disabled={isDirtyActionDisabled}
              onClick={props.onPreviewImpact}
            >
              预览影响
            </StudioButton>
            {props.isEntryEnabled ? (
              <StudioButton
                variant="primary"
                size="sm"
                icon={Save}
                isLoading={props.isSaving}
                disabled={!props.isDirty || props.hasJsonError}
                onClick={props.onSave}
              >
                保存并应用
              </StudioButton>
            ) : (
              <>
                <StudioButton
                  variant="secondary"
                  size="sm"
                  icon={Save}
                  disabled={isDirtyActionDisabled}
                  onClick={props.onSave}
                >
                  {SAVE_DRAFT_LABEL}
                </StudioButton>
                <StudioButton
                  variant="crest"
                  size="sm"
                  icon={Power}
                  isLoading={props.isSaving}
                  disabled={props.hasJsonError}
                  onClick={props.onSaveAndEnable}
                >
                  保存并启用
                </StudioButton>
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** Inline confirmation strip for creating or cloning a plugin instance ID. */
export function InstanceActionForm(props: {
  readonly mode: 'create' | 'clone'
  readonly sourceEntryId?: string
  readonly draftId: string
  readonly isPending: boolean
  readonly onDraftIdChange: (value: string) => void
  readonly onSubmit: (trimmedId: string) => void
  readonly onCancel: () => void
}): JSX.Element {
  const isCloneMode = props.mode === 'clone'
  const trimmedDraftId = props.draftId.trim()
  return (
    <div className={INSTANCE_FORM_CLASS}>
      <span className="text-xs text-[var(--studio-ink-secondary)]">
        {isCloneMode ? (
          <>
            从实例 <span className="studio-mono">{props.sourceEntryId}</span> 克隆为：
          </>
        ) : (
          '创建草稿实例 ID：'
        )}
      </span>
      <StudioInput
        type="text"
        size="sm"
        isMono
        aria-label={isCloneMode ? '克隆新实例 ID' : NEW_INSTANCE_ID_ARIA_LABEL}
        value={props.draftId}
        onChange={(event) => props.onDraftIdChange(event.target.value)}
        className="w-48"
      />
      <StudioButton
        variant="primary"
        size="sm"
        isLoading={props.isPending}
        disabled={trimmedDraftId.length === 0}
        onClick={() => props.onSubmit(trimmedDraftId)}
      >
        {isCloneMode ? '确认克隆' : '确认新增'}
      </StudioButton>
      <StudioButton variant="secondary" size="sm" onClick={props.onCancel}>
        取消
      </StudioButton>
    </div>
  )
}

/** Diagnostic error banner surfaced when the selected plugin entry reports a runtime failure. */
export function EntryDiagnosticAlert(props: {
  readonly diagnostic: NonNullable<ControlPlanePluginEntryView['diagnostic']>
}): JSX.Element {
  const missingServices = props.diagnostic.missingServices
  const hasMissingServices = missingServices !== undefined && missingServices.length > 0
  return (
    <div role="alert" className={DIAGNOSTIC_ALERT_CLASS}>
      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
      <div className="space-y-0.5 min-w-0">
        <div className="font-semibold">运行异常（{props.diagnostic.code}）</div>
        <div className="studio-mono break-all">
          {hasMissingServices
            ? `缺少依赖服务：${missingServices.join(', ')}`
            : props.diagnostic.message}
        </div>
      </div>
    </div>
  )
}
