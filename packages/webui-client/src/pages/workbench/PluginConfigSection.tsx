import type {
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { Code2 } from 'lucide-react'
import { type JSX, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PluginUiHost } from '../../components/PluginUiHost.tsx'
import {
  countTotalSchemaFields,
  extractSchemaOutlineSections,
  SchemaForm,
  type SchemaFormLocateRequest,
  type SchemaFormNotifyFn,
  type SchemaFormSectionDescriptor,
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
const OUTLINE_ACTIVATION_OFFSET_PX = 240
const BOTTOM_SCROLL_THRESHOLD_PX = 8
const PROGRAMMATIC_JUMP_LOCK_MS = 600
const MANUAL_SCROLL_RELEASE_PX = 24
const SCHEMA_SECTION_SELECTOR = '[data-schema-section]'
const HIDDEN_ANCESTOR_SELECTOR = '[data-state="closed"], [inert]'
const SCROLL_OVERFLOW_PATTERN = /(?:auto|scroll|overlay)/
const CREATE_AND_ENABLE_LABEL = '创建并启用'
const SAVE_AND_APPLY_LABEL = '保存并应用'
const SAVE_AND_ENABLE_LABEL = '保存并启用'

function resolveScrollRoot(anchor: HTMLElement | null): HTMLElement | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  let current = anchor?.parentElement ?? null
  while (current !== null && current !== document.body && current !== document.documentElement) {
    const overflowY = window.getComputedStyle(current).overflowY
    if (SCROLL_OVERFLOW_PATTERN.test(overflowY) && current.scrollHeight > current.clientHeight) {
      return current
    }
    current = current.parentElement
  }
  const closestMain = anchor?.closest('main')
  if (closestMain instanceof HTMLElement) return closestMain
  return document.querySelector('main')
}

function isVisibleSectionElement(element: HTMLElement): boolean {
  // StudioCollapse keeps collapsed content mounted with data-state="closed" and inert.
  if (element.closest(HIDDEN_ANCESTOR_SELECTOR) !== null) return false
  return element.getBoundingClientRect().height > 0
}

function isScrolledToBottom(scrollRoot: HTMLElement | null): boolean {
  if (scrollRoot !== null) {
    const remaining = scrollRoot.scrollHeight - scrollRoot.scrollTop - scrollRoot.clientHeight
    return scrollRoot.scrollTop > 0 && remaining <= BOTTOM_SCROLL_THRESHOLD_PX
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  const docEl = document.documentElement
  const remaining = docEl.scrollHeight - window.scrollY - window.innerHeight
  return window.scrollY > 0 && remaining <= BOTTOM_SCROLL_THRESHOLD_PX
}

function findActiveSectionId(
  container: HTMLElement,
  validIds: ReadonlySet<string>,
  scrollRoot: HTMLElement | null,
): string | null {
  const candidates = container.querySelectorAll<HTMLElement>(SCHEMA_SECTION_SELECTOR)
  const visibleSections: Array<{ readonly id: string; readonly top: number }> = []
  for (const element of candidates) {
    const sectionId = element.getAttribute('data-schema-section')
    if (sectionId === null || !validIds.has(sectionId) || !isVisibleSectionElement(element)) {
      continue
    }
    visibleSections.push({ id: sectionId, top: element.getBoundingClientRect().top })
  }
  const firstVisible = visibleSections[0]
  const lastVisible = visibleSections[visibleSections.length - 1]
  if (firstVisible === undefined || lastVisible === undefined) return null
  if (isScrolledToBottom(scrollRoot)) return lastVisible.id

  const containerTop = scrollRoot !== null ? scrollRoot.getBoundingClientRect().top : 0
  const activationLineY = containerTop + OUTLINE_ACTIVATION_OFFSET_PX
  let activeId = firstVisible.id
  for (const section of visibleSections) {
    if (section.top <= activationLineY) activeId = section.id
  }
  return activeId
}

interface PinnedOutlineJump {
  readonly sectionId: string
  readonly unlockAtMs: number
  settledScrollTop: number | null
}

function readCurrentScrollOffset(scrollRoot: HTMLElement | null): number {
  if (scrollRoot !== null) return scrollRoot.scrollTop
  return typeof window !== 'undefined' ? window.scrollY : 0
}

function useActiveOutlineSection(
  containerRef: RefObject<HTMLDivElement | null>,
  sections: readonly SchemaFormSectionDescriptor[],
): {
  readonly activeSectionId: string | null
  readonly markActiveSection: (sectionId: string) => void
} {
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null)
  const pinnedJumpRef = useRef<PinnedOutlineJump | null>(null)
  const sectionIdsKey = sections.map((section) => section.id).join('\0')

  useEffect(() => {
    const container = containerRef.current
    if (!container || sectionIdsKey.length === 0 || typeof window === 'undefined') {
      pinnedJumpRef.current = null
      setActiveSectionId(null)
      return
    }
    const validIds = new Set(sectionIdsKey.split('\0'))
    const scrollRoot = resolveScrollRoot(container)
    let rafId: number | null = null

    const updateActive = (): void => {
      rafId = null
      const currentScrollTop = readCurrentScrollOffset(scrollRoot)
      const pinned = pinnedJumpRef.current
      if (pinned !== null && validIds.has(pinned.sectionId)) {
        if (Date.now() < pinned.unlockAtMs) {
          pinned.settledScrollTop = currentScrollTop
          setActiveSectionId(pinned.sectionId)
          return
        }
        if (pinned.settledScrollTop === null) {
          pinned.settledScrollTop = currentScrollTop
          setActiveSectionId(pinned.sectionId)
          return
        }
        if (Math.abs(currentScrollTop - pinned.settledScrollTop) <= MANUAL_SCROLL_RELEASE_PX) {
          setActiveSectionId(pinned.sectionId)
          return
        }
        pinnedJumpRef.current = null
      }

      const nextId = findActiveSectionId(container, validIds, scrollRoot)
      setActiveSectionId((previousId) => {
        if (nextId !== null) return nextId === previousId ? previousId : nextId
        return previousId !== null && validIds.has(previousId) ? previousId : null
      })
    }

    const scheduleUpdate = (): void => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(updateActive)
    }

    updateActive()
    scrollRoot?.addEventListener('scroll', scheduleUpdate, { passive: true })
    window.addEventListener('scroll', scheduleUpdate, { passive: true })
    window.addEventListener('resize', scheduleUpdate, { passive: true })
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      scrollRoot?.removeEventListener('scroll', scheduleUpdate)
      window.removeEventListener('scroll', scheduleUpdate)
      window.removeEventListener('resize', scheduleUpdate)
    }
  }, [containerRef, sectionIdsKey])

  const markActiveSection = useCallback((sectionId: string): void => {
    pinnedJumpRef.current = {
      sectionId,
      unlockAtMs: Date.now() + PROGRAMMATIC_JUMP_LOCK_MS,
      settledScrollTop: null,
    }
    setActiveSectionId(sectionId)
  }, [])

  return { activeSectionId, markActiveSection }
}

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

function EmptyEntriesConfigView(props: {
  readonly sectionProps: PluginConfigSectionProps
  readonly toolbarRef: RefObject<HTMLDivElement | null>
  readonly sectionContainerRef: RefObject<HTMLDivElement | null>
  readonly outlineSections: readonly SchemaFormSectionDescriptor[]
  readonly activeSectionId: string | null
  readonly estimatedFieldCount: number
  readonly onJumpToSection: (section: {
    readonly id: string
    readonly isAdvanced?: boolean
  }) => void
  readonly editorPane: JSX.Element
}): JSX.Element {
  const { sectionProps } = props
  const trimmedDraftId = sectionProps.draftEntryId.trim()
  const isCreateDisabled =
    sectionProps.isReadOnly || trimmedDraftId.length === 0 || sectionProps.jsonParseError !== null

  return (
    <div ref={props.sectionContainerRef} className="space-y-5">
      <DraftCreationToolbar
        toolbarRef={props.toolbarRef}
        draftEntryId={sectionProps.draftEntryId}
        isJsonSourceOpen={sectionProps.isJsonSourceOpen}
        isReadOnly={sectionProps.isReadOnly}
        hasJsonError={sectionProps.jsonParseError !== null}
        isCreating={sectionProps.isCreatingEntry}
        onDraftEntryIdChange={sectionProps.onDraftEntryIdChange}
        onOpenJsonSource={sectionProps.onOpenJsonSource}
        onReturnToForm={sectionProps.onReturnToForm}
        onCreateDraft={() => sectionProps.onCreateFirstEntry(trimmedDraftId, false)}
        onCreateAndEnable={() => sectionProps.onCreateFirstEntry(trimmedDraftId, true)}
      />
      {props.editorPane}
      <StudioFloatingDock
        toolbarAnchorRef={props.toolbarRef}
        isDirty={sectionProps.isDirty}
        isSaving={sectionProps.isCreatingEntry}
        isSaveDisabled={isCreateDisabled}
        saveLabel={CREATE_AND_ENABLE_LABEL}
        saveIcon="power"
        onSave={
          sectionProps.isReadOnly
            ? undefined
            : () => sectionProps.onCreateFirstEntry(trimmedDraftId, true)
        }
        sections={props.outlineSections}
        activeSectionId={props.activeSectionId}
        estimatedFieldCount={props.estimatedFieldCount}
        onSelectSection={props.onJumpToSection}
      />
    </div>
  )
}

/**
 * Config tab workspace handling unconfigured draft creation (with immediate visible
 * schema editor), instance CRUD, diagnostic alerts, dry-run impact banners, and
 * SchemaForm / custom UI / raw JSON source editing.
 */
export function PluginConfigSection(props: PluginConfigSectionProps): JSX.Element {
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const sectionContainerRef = useRef<HTMLDivElement | null>(null)
  const hasConfigEditor = props.detail.projectedSchema !== null || props.hasCustomUi
  const isUsingSchemaForm =
    !props.isJsonSourceOpen &&
    (!props.hasCustomUi || props.isSchemaFallback) &&
    props.detail.projectedSchema !== null
  const outlineSections = useMemo(
    () => (isUsingSchemaForm ? extractSchemaOutlineSections(props.detail.projectedSchema) : []),
    [isUsingSchemaForm, props.detail.projectedSchema],
  )
  const { activeSectionId, markActiveSection } = useActiveOutlineSection(
    sectionContainerRef,
    outlineSections,
  )
  const handleJumpToSection = useCallback(
    (section: { readonly id: string; readonly isAdvanced?: boolean }): void => {
      markActiveSection(section.id)
      props.onSelectSection?.(section)
    },
    [markActiveSection, props.onSelectSection],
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

  const trimmedDraftId = props.draftEntryId.trim()
  const editorPane = (
    <ConfigEditorPane
      detail={props.detail}
      activeEntry={props.entries.length === 0 ? null : props.activeEntry}
      fallbackEntryId={props.entries.length === 0 ? trimmedDraftId || undefined : undefined}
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
    return (
      <EmptyEntriesConfigView
        sectionProps={props}
        toolbarRef={toolbarRef}
        sectionContainerRef={sectionContainerRef}
        outlineSections={outlineSections}
        activeSectionId={activeSectionId}
        estimatedFieldCount={estimatedFieldCount}
        onJumpToSection={handleJumpToSection}
        editorPane={editorPane}
      />
    )
  }

  const isEntryEnabled = Boolean(props.activeEntry?.enabled)
  const isDirtyActionDisabled =
    !props.isDirty || props.jsonParseError !== null || props.isSavingConfig

  return (
    <div ref={sectionContainerRef} className="space-y-5">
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
      {editorPane}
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
        activeSectionId={activeSectionId}
        estimatedFieldCount={estimatedFieldCount}
        onSelectSection={handleJumpToSection}
      />
    </div>
  )
}
