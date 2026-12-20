import type {
  ControlPlaneConfigPatchResult,
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import {
  AlertTriangle,
  Code2,
  Copy,
  Eye,
  Plus,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { type JSX, useState } from 'react'
import { PluginUiHost } from '../../components/PluginUiHost.tsx'
import { StudioTooltip } from '../../components/StudioShell.tsx'
import { SchemaForm, type SchemaFormNotifyFn } from '../../components/schema-form/index.ts'
import { LunarDiamondDot, StudioButton } from '../../components/ui/index.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  deriveSuggestedEntryId,
  type PreviewImpactState,
  resolveEntryStatusMeta,
  resolveImpactLevelLabel,
} from './helpers.ts'

const JSON_TEXTAREA_ROWS = 16

function UnconfiguredPluginCard(props: {
  readonly packageName: string
  readonly displayName: string
  readonly isReadOnly: boolean
  readonly isCreating: boolean
  readonly onCreate: (entryId: string) => void
}): JSX.Element {
  const [entryId, setEntryId] = useState(() => deriveSuggestedEntryId(props.packageName, []))
  return (
    <div className="studio-crystal p-6 space-y-3">
      <div className="space-y-1">
        <h3 className="studio-title text-sm">尚未添加配置实例</h3>
        <p className="text-xs text-[var(--studio-ink-secondary)]">
          「{props.displayName}」已安装，创建一个配置实例后即可开始使用与调整参数。
        </p>
      </div>
      {!props.isReadOnly && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            aria-label="新实例 ID"
            value={entryId}
            onChange={(event) => setEntryId(event.target.value)}
            placeholder="输入实例 ID（如 llm-main）"
            className="studio-input studio-mono w-56"
          />
          <StudioButton
            variant="primary"
            size="md"
            icon={Plus}
            isLoading={props.isCreating}
            disabled={entryId.trim().length === 0}
            onClick={() => props.onCreate(entryId.trim())}
          >
            创建并启用实例
          </StudioButton>
        </div>
      )}
    </div>
  )
}

function PreviewImpactBanner(props: {
  readonly preview: ControlPlaneConfigPatchResult
  readonly onRequestRestart?: () => void
  readonly isRestarting?: boolean
  readonly isApplied?: boolean
}): JSX.Element {
  const { preview } = props
  const toneClass = preview.restartRequired
    ? 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
    : 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
  const levelLabel = resolveImpactLevelLabel(preview.level)

  return (
    <div
      role="status"
      data-testid="plugin-config-impact-banner"
      className={`px-4 py-2.5 rounded-[var(--studio-radius-md)] border text-xs flex flex-wrap items-center justify-between gap-3 ${toneClass}`}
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

function InstanceSelectorBar(props: {
  readonly detail: PluginsGetDetailOutput
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly isReadOnly: boolean
  readonly onSelectEntry: (entryId: string) => void
  readonly onOpenCreate: () => void
  readonly onOpenClone: () => void
  readonly onRequestDelete: () => void
}): JSX.Element {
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
              className={
                isSelected
                  ? 'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
                  : undefined
              }
            >
              <LunarDiamondDot tone={statusMeta.tone} />
              <span className="studio-mono">{entry.id}</span>
            </StudioButton>
          )
        })}
        {props.detail.manifest.reusable && !props.isReadOnly && (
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
      {props.activeEntry !== null && !props.isReadOnly && !props.detail.isProtected && (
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

function ConfigActionToolbar(props: {
  readonly isJsonSourceOpen: boolean
  readonly isReadOnly: boolean
  readonly isDirty: boolean
  readonly hasJsonError: boolean
  readonly isSaving: boolean
  readonly onOpenJsonSource: () => void
  readonly onReturnToForm: () => void
  readonly onPreviewImpact: () => void
  readonly onSave: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        {props.isJsonSourceOpen && (
          <StudioButton
            variant="ghost"
            size="sm"
            icon={SlidersHorizontal}
            onClick={props.onReturnToForm}
          >
            返回表单
          </StudioButton>
        )}
      </div>
      <div className="flex items-center gap-2">
        {!props.isJsonSourceOpen && (
          <StudioTooltip label="编辑源码" side="bottom">
            <StudioButton
              variant="ghost"
              size="sm"
              isIconOnly
              icon={Code2}
              aria-label="编辑源码"
              onClick={props.onOpenJsonSource}
            />
          </StudioTooltip>
        )}
        {!props.isReadOnly && (
          <>
            <StudioButton
              variant="secondary"
              size="sm"
              icon={Eye}
              disabled={!props.isDirty || props.hasJsonError || props.isSaving}
              onClick={props.onPreviewImpact}
            >
              预览影响
            </StudioButton>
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
          </>
        )}
      </div>
    </div>
  )
}

function InstanceActionForm(props: {
  readonly mode: 'create' | 'clone'
  readonly sourceEntryId?: string
  readonly draftId: string
  readonly isPending: boolean
  readonly onDraftIdChange: (value: string) => void
  readonly onSubmit: (trimmedId: string) => void
  readonly onCancel: () => void
}): JSX.Element {
  const isCloneMode = props.mode === 'clone'
  return (
    <div className="studio-crystal p-3 border-[var(--studio-accent-border)] flex flex-wrap items-center gap-2">
      <span className="text-xs text-[var(--studio-ink-secondary)]">
        {isCloneMode ? (
          <>
            从实例 <span className="studio-mono">{props.sourceEntryId}</span> 克隆为：
          </>
        ) : (
          '创建新实例 ID：'
        )}
      </span>
      <input
        type="text"
        aria-label={isCloneMode ? '克隆新实例 ID' : '新实例 ID'}
        value={props.draftId}
        onChange={(event) => props.onDraftIdChange(event.target.value)}
        className="studio-input studio-mono w-48 h-7"
      />
      <StudioButton
        variant="primary"
        size="sm"
        isLoading={props.isPending}
        disabled={props.draftId.trim().length === 0}
        onClick={() => props.onSubmit(props.draftId.trim())}
      >
        {isCloneMode ? '确认克隆' : '确认新增'}
      </StudioButton>
      <StudioButton variant="secondary" size="sm" onClick={props.onCancel}>
        取消
      </StudioButton>
    </div>
  )
}

function EntryDiagnosticAlert(props: {
  readonly diagnostic: NonNullable<ControlPlanePluginEntryView['diagnostic']>
}): JSX.Element {
  return (
    <div
      role="alert"
      className="p-3.5 rounded-[var(--studio-radius-md)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)] flex items-start gap-2.5"
    >
      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
      <div className="space-y-0.5 min-w-0">
        <div className="font-semibold">运行异常（{props.diagnostic.code}）</div>
        <div className="studio-mono break-all">
          {props.diagnostic.missingServices?.length
            ? `缺少依赖服务：${props.diagnostic.missingServices.join(', ')}`
            : props.diagnostic.message}
        </div>
      </div>
    </div>
  )
}

function ConfigEditorPane(props: {
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly isJsonSourceOpen: boolean
  readonly isSchemaFallback: boolean
  readonly hasCustomUi: boolean
  readonly isReadOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly rpcClient: ControlPlaneRpcClient
  readonly draftConfig: Record<string, unknown>
  readonly rawJsonText: string
  readonly jsonParseError: string | null
  readonly matchingConfigMcpApp?: McpAppManifestEntry
  readonly mcpApps?: readonly McpAppManifestEntry[]
  readonly onDraftConfigChange: (next: Record<string, unknown>) => void
  readonly onRawJsonChange: (text: string) => void
  readonly onOpenJsonSource: () => void
  readonly onFallbackToSchema: () => void
  readonly onNotify: SchemaFormNotifyFn
}): JSX.Element {
  if (props.isJsonSourceOpen) {
    return (
      <div className="space-y-2">
        <textarea
          aria-label="插件配置 JSON 源码"
          rows={JSON_TEXTAREA_ROWS}
          disabled={props.isReadOnly}
          value={props.rawJsonText}
          onChange={(event) => props.onRawJsonChange(event.target.value)}
          className="w-full p-3 text-xs studio-mono rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent-border)]"
        />
        {props.jsonParseError !== null && (
          <p role="alert" className="text-xs text-[var(--studio-danger)]">
            {props.jsonParseError}
          </p>
        )}
      </div>
    )
  }
  if (props.hasCustomUi && !props.isSchemaFallback) {
    return (
      <PluginUiHost
        pluginId={props.detail.packageName}
        manifest={props.detail.manifest}
        customEntryUrl={props.detail.customConfigEntryUrl}
        entry={props.activeEntry}
        value={props.draftConfig}
        onChange={props.onDraftConfigChange}
        projectedSchema={props.detail.projectedSchema}
        rpcClient={props.rpcClient}
        readOnly={props.isReadOnly}
        theme={props.theme}
        onNotify={props.onNotify}
        registeredMcpApp={props.matchingConfigMcpApp}
        mcpApps={props.mcpApps}
        onFallbackToSchema={
          props.detail.projectedSchema !== null ? props.onFallbackToSchema : undefined
        }
        onFallbackToJsonc={props.onOpenJsonSource}
      />
    )
  }
  if (props.detail.projectedSchema !== null) {
    return (
      <SchemaForm
        projectedSchema={props.detail.projectedSchema}
        value={props.draftConfig}
        onChange={props.onDraftConfigChange}
        rpcClient={props.rpcClient}
        entryId={props.activeEntry?.id}
        readOnly={props.isReadOnly}
        onNotify={props.onNotify}
      />
    )
  }
  return (
    <div className="studio-crystal p-4 border-dashed text-xs text-[var(--studio-ink-muted)] space-y-2.5">
      <p>该插件没有可视化配置项，你可以直接编辑 JSON 源码。</p>
      <StudioButton variant="secondary" size="sm" icon={Code2} onClick={props.onOpenJsonSource}>
        编辑源码
      </StudioButton>
    </div>
  )
}

/** Props accepted by {@link PluginConfigSection}. */
export interface PluginConfigSectionProps {
  readonly detail: PluginsGetDetailOutput
  readonly entries: readonly ControlPlanePluginEntryView[]
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly isReadOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly rpcClient: ControlPlaneRpcClient
  readonly hasCustomUi: boolean
  readonly isJsonSourceOpen: boolean
  readonly isSchemaFallback: boolean
  readonly isDirty: boolean
  readonly draftConfig: Record<string, unknown>
  readonly rawJsonText: string
  readonly jsonParseError: string | null
  readonly instanceActionMode: 'create' | 'clone' | null
  readonly instanceDraftId: string
  readonly previewResult: PreviewImpactState | null
  readonly isCreatingEntry: boolean
  readonly isCloningEntry: boolean
  readonly isSavingConfig: boolean
  readonly isRestarting: boolean
  readonly matchingConfigMcpApp?: McpAppManifestEntry
  readonly mcpApps?: readonly McpAppManifestEntry[]
  readonly onSelectEntry: (entryId: string) => void
  readonly onOpenInstanceAction: (mode: 'create' | 'clone') => void
  readonly onInstanceDraftIdChange: (value: string) => void
  readonly onSubmitInstanceAction: (trimmedId: string) => void
  readonly onCancelInstanceAction: () => void
  readonly onCreateFirstEntry: (entryId: string) => void
  readonly onRequestDeleteEntry: () => void
  readonly onOpenJsonSource: () => void
  readonly onReturnToForm: () => void
  readonly onFallbackToSchema: () => void
  readonly onPreviewImpact: () => void
  readonly onSaveConfig: () => void
  readonly onRequestRestart: () => void
  readonly onDraftConfigChange: (next: Record<string, unknown>) => void
  readonly onRawJsonChange: (text: string) => void
  readonly onNotify: SchemaFormNotifyFn
}

/**
 * Config tab workspace handling instance CRUD, diagnostic alerts, dry-run impact banners,
 * and SchemaForm / custom UI / raw JSON source editing.
 */
export function PluginConfigSection(props: PluginConfigSectionProps): JSX.Element {
  if (props.entries.length === 0) {
    return (
      <UnconfiguredPluginCard
        packageName={props.detail.packageName}
        displayName={props.detail.manifest.displayName}
        isReadOnly={props.isReadOnly}
        isCreating={props.isCreatingEntry}
        onCreate={props.onCreateFirstEntry}
      />
    )
  }
  return (
    <div className="space-y-4">
      <InstanceSelectorBar
        detail={props.detail}
        entries={props.entries}
        activeEntry={props.activeEntry}
        isReadOnly={props.isReadOnly}
        onSelectEntry={props.onSelectEntry}
        onOpenCreate={() => props.onOpenInstanceAction('create')}
        onOpenClone={() => props.onOpenInstanceAction('clone')}
        onRequestDelete={props.onRequestDeleteEntry}
      />
      {props.instanceActionMode !== null && (
        <InstanceActionForm
          mode={props.instanceActionMode}
          sourceEntryId={props.activeEntry?.id}
          draftId={props.instanceDraftId}
          isPending={props.isCreatingEntry || props.isCloningEntry}
          onDraftIdChange={props.onInstanceDraftIdChange}
          onSubmit={props.onSubmitInstanceAction}
          onCancel={props.onCancelInstanceAction}
        />
      )}
      {props.activeEntry?.diagnostic && (
        <EntryDiagnosticAlert diagnostic={props.activeEntry.diagnostic} />
      )}
      <ConfigActionToolbar
        isJsonSourceOpen={props.isJsonSourceOpen}
        isReadOnly={props.isReadOnly}
        isDirty={props.isDirty}
        hasJsonError={props.jsonParseError !== null}
        isSaving={props.isSavingConfig}
        onOpenJsonSource={props.onOpenJsonSource}
        onReturnToForm={props.onReturnToForm}
        onPreviewImpact={props.onPreviewImpact}
        onSave={props.onSaveConfig}
      />
      {props.previewResult !== null && (
        <PreviewImpactBanner
          preview={props.previewResult.result}
          isApplied={props.previewResult.isApplied}
          isRestarting={props.isRestarting}
          onRequestRestart={props.onRequestRestart}
        />
      )}
      <ConfigEditorPane
        detail={props.detail}
        activeEntry={props.activeEntry}
        isJsonSourceOpen={props.isJsonSourceOpen}
        isSchemaFallback={props.isSchemaFallback}
        hasCustomUi={props.hasCustomUi}
        isReadOnly={props.isReadOnly}
        theme={props.theme}
        rpcClient={props.rpcClient}
        draftConfig={props.draftConfig}
        rawJsonText={props.rawJsonText}
        jsonParseError={props.jsonParseError}
        matchingConfigMcpApp={props.matchingConfigMcpApp}
        mcpApps={props.mcpApps}
        onDraftConfigChange={props.onDraftConfigChange}
        onRawJsonChange={props.onRawJsonChange}
        onOpenJsonSource={props.onOpenJsonSource}
        onFallbackToSchema={props.onFallbackToSchema}
        onNotify={props.onNotify}
      />
    </div>
  )
}
