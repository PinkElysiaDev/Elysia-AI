import type {
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { Code2 } from 'lucide-react'
import type { JSX } from 'react'
import { PluginUiHost } from '../../components/PluginUiHost.tsx'
import { SchemaForm, type SchemaFormNotifyFn } from '../../components/schema-form/index.ts'
import { StudioButton, StudioTextarea } from '../../components/ui/index.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  ConfigActionToolbar,
  DraftCreationToolbar,
  EntryDiagnosticAlert,
  InstanceActionForm,
  InstanceSelectorBar,
  PreviewImpactBanner,
  ZeroConfigEmptyCard,
} from './ConfigSectionParts.tsx'
import type { PreviewImpactState } from './helpers.ts'

const JSON_TEXTAREA_ROWS = 16

function ConfigEditorPane(props: {
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly fallbackEntryId?: string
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
      <div className="studio-crystal p-4 space-y-2">
        <StudioTextarea
          isMono
          aria-label="插件配置 JSON 源码"
          rows={JSON_TEXTAREA_ROWS}
          disabled={props.isReadOnly}
          value={props.rawJsonText}
          onChange={(event) => props.onRawJsonChange(event.target.value)}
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
        entryId={props.activeEntry?.id ?? props.fallbackEntryId}
        readOnly={props.isReadOnly}
        onNotify={props.onNotify}
      />
    )
  }
  return (
    <div className="studio-crystal p-5 border-dashed text-xs text-[var(--studio-ink-muted)] space-y-2.5">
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
  readonly draftEntryId: string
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
  readonly onDraftEntryIdChange: (nextId: string) => void
  readonly onCreateFirstEntry: (entryId: string, shouldEnable: boolean) => void
  readonly onRequestDeleteEntry: () => void
  readonly onOpenJsonSource: () => void
  readonly onReturnToForm: () => void
  readonly onFallbackToSchema: () => void
  readonly onPreviewImpact: () => void
  readonly onSaveConfig: () => void
  readonly onSaveAndEnable: () => void
  readonly onRequestRestart: () => void
  readonly onDraftConfigChange: (next: Record<string, unknown>) => void
  readonly onRawJsonChange: (text: string) => void
  readonly onNotify: SchemaFormNotifyFn
}

/**
 * Config tab workspace handling unconfigured draft creation (with immediate visible
 * schema editor), instance CRUD, diagnostic alerts, dry-run impact banners, and
 * SchemaForm / custom UI / raw JSON source editing.
 */
export function PluginConfigSection(props: PluginConfigSectionProps): JSX.Element {
  const hasConfigEditor = props.detail.projectedSchema !== null || props.hasCustomUi
  const renderEditorPane = (
    activeEntry: ControlPlanePluginEntryView | null,
    fallbackEntryId?: string,
  ): JSX.Element => (
    <ConfigEditorPane
      detail={props.detail}
      activeEntry={activeEntry}
      fallbackEntryId={fallbackEntryId}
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
  )

  if (props.entries.length === 0) {
    if (!hasConfigEditor) {
      return (
        <ZeroConfigEmptyCard
          displayName={props.detail.manifest.displayName}
          draftEntryId={props.draftEntryId}
          isReadOnly={props.isReadOnly}
          isCreating={props.isCreatingEntry}
          onDraftEntryIdChange={props.onDraftEntryIdChange}
          onCreate={props.onCreateFirstEntry}
        />
      )
    }

    const trimmedDraftId = props.draftEntryId.trim()
    return (
      <div className="space-y-5">
        <DraftCreationToolbar
          draftEntryId={props.draftEntryId}
          isJsonSourceOpen={props.isJsonSourceOpen}
          isReadOnly={props.isReadOnly}
          hasJsonError={props.jsonParseError !== null}
          isCreating={props.isCreatingEntry}
          onDraftEntryIdChange={props.onDraftEntryIdChange}
          onOpenJsonSource={props.onOpenJsonSource}
          onReturnToForm={props.onReturnToForm}
          onCreateDraft={() => props.onCreateFirstEntry(trimmedDraftId, false)}
          onCreateAndEnable={() => props.onCreateFirstEntry(trimmedDraftId, true)}
        />
        {renderEditorPane(null, trimmedDraftId || undefined)}
      </div>
    )
  }

  return (
    <div className="space-y-5">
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
        isEntryEnabled={Boolean(props.activeEntry?.enabled)}
        isJsonSourceOpen={props.isJsonSourceOpen}
        isReadOnly={props.isReadOnly}
        isDirty={props.isDirty}
        hasJsonError={props.jsonParseError !== null}
        isSaving={props.isSavingConfig}
        onOpenJsonSource={props.onOpenJsonSource}
        onReturnToForm={props.onReturnToForm}
        onPreviewImpact={props.onPreviewImpact}
        onSave={props.onSaveConfig}
        onSaveAndEnable={props.onSaveAndEnable}
      />
      {props.previewResult !== null && (
        <PreviewImpactBanner
          preview={props.previewResult.result}
          isApplied={props.previewResult.isApplied}
          isRestarting={props.isRestarting}
          onRequestRestart={props.onRequestRestart}
        />
      )}
      {renderEditorPane(props.activeEntry)}
    </div>
  )
}
