import type {
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { Code2 } from 'lucide-react'
import { type JSX, useMemo, useRef } from 'react'
import { PluginUiHost } from '../../components/PluginUiHost.tsx'
import {
  countTotalSchemaFields,
  extractSchemaOutlineSections,
  SchemaForm,
  type SchemaFormLocateRequest,
  type SchemaFormNotifyFn,
} from '../../components/schema-form/index.ts'
import {
  type FloatingDockImpactPreview,
  StudioButton,
  StudioFloatingDock,
  StudioTextarea,
} from '../../components/ui/index.ts'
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
const CREATE_AND_ENABLE_LABEL = '创建并启用'
const SAVE_AND_APPLY_LABEL = '保存并应用'
const SAVE_AND_ENABLE_LABEL = '保存并启用'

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
  readonly locateRequest?: SchemaFormLocateRequest | null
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
        locateRequest={props.locateRequest}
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
  readonly locateRequest?: SchemaFormLocateRequest | null
  readonly onSelectSection?: (section: {
    readonly id: string
    readonly isAdvanced?: boolean
  }) => void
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
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const hasConfigEditor = props.detail.projectedSchema !== null || props.hasCustomUi
  const isUsingSchemaForm =
    !props.isJsonSourceOpen &&
    (!props.hasCustomUi || props.isSchemaFallback) &&
    props.detail.projectedSchema !== null
  const outlineSections = useMemo(
    () => (isUsingSchemaForm ? extractSchemaOutlineSections(props.detail.projectedSchema) : []),
    [isUsingSchemaForm, props.detail.projectedSchema],
  )
  const estimatedFieldCount = useMemo(
    () => (isUsingSchemaForm ? countTotalSchemaFields(props.detail.projectedSchema) : 0),
    [isUsingSchemaForm, props.detail.projectedSchema],
  )
  const floatingImpact = useMemo<FloatingDockImpactPreview | null>(
    () =>
      props.previewResult !== null
        ? {
            isApplied: props.previewResult.isApplied,
            level: props.previewResult.result.level,
            isRestartRequired: props.previewResult.result.restartRequired,
            changedPointers: props.previewResult.result.changedPointers,
            affectedEntryIds: props.previewResult.result.affectedEntryIds,
          }
        : null,
    [props.previewResult],
  )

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
      locateRequest={props.locateRequest}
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
    const isCreateDisabled =
      props.isReadOnly || trimmedDraftId.length === 0 || props.jsonParseError !== null
    return (
      <div className="space-y-5">
        <DraftCreationToolbar
          toolbarRef={toolbarRef}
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
        <StudioFloatingDock
          toolbarAnchorRef={toolbarRef}
          isDirty={props.isDirty}
          isSaving={props.isCreatingEntry}
          isSaveDisabled={isCreateDisabled}
          saveLabel={CREATE_AND_ENABLE_LABEL}
          saveIcon="power"
          onSave={
            props.isReadOnly ? undefined : () => props.onCreateFirstEntry(trimmedDraftId, true)
          }
          sections={outlineSections}
          estimatedFieldCount={estimatedFieldCount}
          onSelectSection={props.onSelectSection}
        />
      </div>
    )
  }

  const isEntryEnabled = Boolean(props.activeEntry?.enabled)
  const isDirtyActionDisabled =
    !props.isDirty || props.jsonParseError !== null || props.isSavingConfig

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
        toolbarRef={toolbarRef}
        isEntryEnabled={isEntryEnabled}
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
      <StudioFloatingDock
        toolbarAnchorRef={toolbarRef}
        isDirty={props.isDirty}
        isSaving={props.isSavingConfig}
        isSaveDisabled={
          props.isReadOnly || props.jsonParseError !== null || (isEntryEnabled && !props.isDirty)
        }
        saveLabel={isEntryEnabled ? SAVE_AND_APPLY_LABEL : SAVE_AND_ENABLE_LABEL}
        saveIcon={isEntryEnabled ? 'save' : 'power'}
        onSave={
          props.isReadOnly ? undefined : isEntryEnabled ? props.onSaveConfig : props.onSaveAndEnable
        }
        isPreviewDisabled={props.isReadOnly || isDirtyActionDisabled}
        onPreview={props.isReadOnly ? undefined : props.onPreviewImpact}
        impactResult={floatingImpact}
        isRestarting={props.isRestarting}
        onRequestRestart={props.onRequestRestart}
        sections={outlineSections}
        estimatedFieldCount={estimatedFieldCount}
        onSelectSection={props.onSelectSection}
      />
    </div>
  )
}
