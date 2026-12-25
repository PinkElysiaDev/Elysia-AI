import type {
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import * as Tooltip from '@radix-ui/react-tooltip'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { type JSX, useCallback, useMemo, useRef, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import { STUDIO_TOOLTIP_DELAY_MS } from '../components/StudioShell.tsx'
import type { SchemaFormNotifyFn } from '../components/schema-form/index.ts'
import {
  STUDIO_PAGE_MAX_WIDTH_CLASS,
  StudioTabStrip,
  useStudioToast,
} from '../components/ui/index.ts'
import { TAB_PANE_VARIANTS } from '../lib/motion.ts'
import { resolveDefaultTabId, TAB_CONFIG, TAB_LLM_SOURCES } from '../lib/plugin-workbench-tabs.ts'
import { isPluginIdMatchingPackage } from '../lib/router.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import type { DraftGuardBypassOptions } from '../lib/unsaved-draft-diff.ts'
import {
  APP_TAB_PREFIX,
  buildWorkbenchTabs,
  deriveSuggestedEntryId,
  type PreviewImpactState,
  resolvePluginWorkspaceApps,
} from './workbench/helpers.ts'
import { PluginConfigSection } from './workbench/PluginConfigSection.tsx'
import { usePluginWorkbenchMutations } from './workbench/usePluginWorkbenchMutations.ts'
import { useWorkbenchDraftConfig } from './workbench/useWorkbenchDraftConfig.ts'
import { WorkbenchHeaderBar } from './workbench/WorkbenchHeader.tsx'
import {
  PluginWorkbenchErrorView,
  PluginWorkbenchLoadingView,
  renderStandaloneCompositeTab,
  WorkbenchTabContent,
} from './workbench/WorkbenchTabContent.tsx'

const WORKBENCH_LAYOUT_GROUP_PREFIX = 'plugin-workbench-'
const WORKBENCH_TABS_ARIA_LABEL = '插件工作台标签页'
const SANDBOXED_APP_BODY_CLASS = 'flex-1 w-full p-4 sm:p-6'
const STANDARD_BODY_CLASS = `flex-1 ${STUDIO_PAGE_MAX_WIDTH_CLASS} py-6`
const EMPTY_PLUGIN_ENTRIES: readonly ControlPlanePluginEntryView[] = []

/** Props accepted by {@link PluginWorkbenchPage}. */
export interface PluginWorkbenchPageProps {
  /** Canonical npm package name or entry ID rendered in this dedicated page. */
  readonly pluginOrEntryId: string
  /** Optional active entry ID synced from URL query string (`?entry=...`). */
  readonly activeEntryId?: string
  /** Optional active tab ID synced from URL query string (`?tab=...`). */
  readonly activeTab?: string
  /** Optional control plane RPC client override (defaults to `defaultRpcClient`). */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write mutations when viewing as a read-only `observer` principal. */
  readonly isReadOnly?: boolean
  /** Registered MCP Apps from `GET /api/manifest`. */
  readonly mcpApps?: readonly McpAppManifestEntry[]
  /** Registered UI slot descriptors from `GET /api/manifest`. */
  readonly slots?: readonly WebuiSlotRegistration[]
  /** Callback invoked when the operator selects a different plugin instance entry. */
  readonly onSelectEntry?: (entryId: string | null, options?: DraftGuardBypassOptions) => void
  /** Callback invoked when the operator switches workbench tabs. */
  readonly onSelectTab?: (tabId: string, options?: DraftGuardBypassOptions) => void
  /** Callback invoked after uninstalling the plugin package so the host can navigate away. */
  readonly onPluginUninstalled?: () => void
  /** Callback forwarded to sandboxed apps requesting `ui/open-route`. */
  readonly onOpenRoute?: (route: string) => void
  /** Callback forwarding diagnostic inspection payloads to the host detail drawer. */
  readonly onInspect?: (title: string, payload: unknown) => void
}

function resolveActiveEntry(
  entries: readonly ControlPlanePluginEntryView[],
  preferredIds: readonly (string | null | undefined)[],
): ControlPlanePluginEntryView | null {
  if (entries.length === 0) return null
  for (const candidate of preferredIds) {
    if (!candidate) continue
    const matched = entries.find((entry) => entry.id === candidate)
    if (matched !== undefined) return matched
  }
  return entries[0] ?? null
}

function isValidPluginDetailPayload(
  rawDetail: PluginsGetDetailOutput | undefined,
): rawDetail is PluginsGetDetailOutput {
  return (
    rawDetail !== undefined && rawDetail.manifest !== undefined && Array.isArray(rawDetail.entries)
  )
}

function WorkbenchConfirmDialogs(props: {
  readonly packageName: string
  readonly activeEntryId: string
  readonly isConfirmDeleteOpen: boolean
  readonly isConfirmUninstallOpen: boolean
  readonly onCancelDelete: () => void
  readonly onConfirmDelete: () => void
  readonly onCancelUninstall: () => void
  readonly onConfirmUninstall: () => void
}): JSX.Element {
  return (
    <>
      <ConfirmDialog
        isOpen={props.isConfirmDeleteOpen}
        title={`确认移除实例「${props.activeEntryId}」？`}
        description="将从配置中移除该插件实例并停止运行（已安装的插件包不会删除）。"
        confirmLabel="确认移除实例"
        tone="danger"
        onCancel={props.onCancelDelete}
        onConfirm={props.onConfirmDelete}
      />
      <ConfirmDialog
        isOpen={props.isConfirmUninstallOpen}
        title={`确认卸载插件包「${props.packageName}」？`}
        description="将清理关联配置实例并从本地依赖中卸载该插件包。"
        confirmLabel="确认卸载"
        tone="danger"
        onCancel={props.onCancelUninstall}
        onConfirm={props.onConfirmUninstall}
      />
    </>
  )
}

/**
 * Dedicated per-plugin workbench page hosting plugin configuration, multi-instance management,
 * scope filtering, composite system views (`runtime`, `mcp`, `memory`), and plugin-owned
 * sandboxed MCP App workspace tabs.
 *
 * @param props - Target plugin identifier, active entry/tab state, manifest apps, and callbacks.
 * @returns Full-featured per-plugin workbench view.
 */
export function PluginWorkbenchPage(props: PluginWorkbenchPageProps): JSX.Element {
  const rpcClient = props.rpcClient ?? defaultRpcClient
  const isReadOnly = props.isReadOnly ?? false
  const queryClient = useQueryClient()
  const theme = useStudioStore((state) => state.theme)
  const pushToast = useStudioToast()

  const detailQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginDetail(props.pluginOrEntryId),
    queryFn: ({ signal }) =>
      rpcClient.call('plugins/getDetail', { pluginOrEntryId: props.pluginOrEntryId }, signal),
  })
  const detail = isValidPluginDetailPayload(detailQuery.data) ? detailQuery.data : undefined
  const entries = detail?.entries ?? EMPTY_PLUGIN_ENTRIES

  const [localEntryId, setLocalEntryId] = useState<string | null>(null)
  const [localTabId, setLocalTabId] = useState<string | null>(null)
  const [instanceActionMode, setInstanceActionMode] = useState<'create' | 'clone' | null>(null)
  const [instanceDraftId, setInstanceDraftId] = useState('')
  const [isConfirmDeleteOpen, setIsConfirmDeleteOpen] = useState(false)
  const [isConfirmUninstallOpen, setIsConfirmUninstallOpen] = useState(false)
  const [previewResult, setPreviewResult] = useState<PreviewImpactState | null>(null)
  const [shouldAutoOpenLlmSourceForm, setShouldAutoOpenLlmSourceForm] = useState(false)

  const notify: SchemaFormNotifyFn = useCallback(
    (message, tone = 'info') => {
      pushToast({ message, tone })
    },
    [pushToast],
  )
  const clearPreview = useCallback(() => setPreviewResult(null), [])

  const isEntryControlled = props.onSelectEntry !== undefined
  const activeEntry = useMemo(
    () =>
      resolveActiveEntry(
        entries,
        isEntryControlled
          ? [props.activeEntryId, detail?.selectedEntryId]
          : [props.activeEntryId, localEntryId, detail?.selectedEntryId],
      ),
    [detail?.selectedEntryId, entries, isEntryControlled, localEntryId, props.activeEntryId],
  )

  const workspaceApps = useMemo(
    () => (detail ? resolvePluginWorkspaceApps(detail, props.mcpApps, props.slots) : []),
    [detail, props.mcpApps, props.slots],
  )
  const tabModel = useMemo(
    () =>
      detail
        ? buildWorkbenchTabs(detail, activeEntry, workspaceApps)
        : { tabs: [], defaultTabId: resolveDefaultTabId(props.pluginOrEntryId) },
    [activeEntry, detail, props.pluginOrEntryId, workspaceApps],
  )
  const hasConfigTab = detail !== undefined && tabModel.tabs.some((tab) => tab.id === TAB_CONFIG)

  const activeTabIdRef = useRef(TAB_CONFIG)
  const selectTab = useCallback(
    (tabId: string, options?: DraftGuardBypassOptions) => {
      if (props.onSelectTab) {
        props.onSelectTab(tabId, options)
        return
      }
      setLocalTabId(tabId)
    },
    [props.onSelectTab],
  )
  const ensureConfigTab = useCallback(() => {
    if (!hasConfigTab || activeTabIdRef.current === TAB_CONFIG) return
    selectTab(TAB_CONFIG, { shouldBypassDraftGuard: true })
  }, [hasConfigTab, selectTab])

  const draft = useWorkbenchDraftConfig({
    pluginOrEntryId: props.pluginOrEntryId,
    detail,
    entries,
    activeEntry,
    isEnabled: hasConfigTab,
    notify,
    onClearPreview: clearPreview,
    onEnsureConfigTab: ensureConfigTab,
  })

  const [prevPluginOrEntryId, setPrevPluginOrEntryId] = useState(props.pluginOrEntryId)
  if (prevPluginOrEntryId !== props.pluginOrEntryId) {
    setPrevPluginOrEntryId(props.pluginOrEntryId)
    setLocalEntryId(null)
    setLocalTabId(null)
    setInstanceActionMode(null)
    setShouldAutoOpenLlmSourceForm(false)
    draft.resetForPluginChange()
  }

  const isTabControlled = props.onSelectTab !== undefined
  const requestedTab = isTabControlled
    ? (props.activeTab ?? tabModel.defaultTabId)
    : (props.activeTab ?? localTabId ?? tabModel.defaultTabId)
  const activeTabDescriptor =
    tabModel.tabs.find((tab) => tab.id === requestedTab) ??
    tabModel.tabs.find((tab) => tab.id === tabModel.defaultTabId) ??
    tabModel.tabs[0]
  const activeTabId = activeTabDescriptor?.id ?? tabModel.defaultTabId
  activeTabIdRef.current = activeTabId

  const selectEntry = useCallback(
    (entryId: string | null, options?: DraftGuardBypassOptions) => {
      if (props.onSelectEntry) {
        props.onSelectEntry(entryId, options)
        return
      }
      setLocalEntryId(entryId)
    },
    [props.onSelectEntry],
  )

  const invalidatePluginQueries = useCallback(() => {
    const keys = [
      STUDIO_QUERY_KEYS.pluginsCatalog,
      STUDIO_QUERY_KEYS.pluginDetail(props.pluginOrEntryId),
      STUDIO_QUERY_KEYS.diagnosticsPlugins,
      STUDIO_QUERY_KEYS.configMasked,
      STUDIO_QUERY_KEYS.manifest,
      STUDIO_QUERY_KEYS.llmModels,
    ]
    for (const queryKey of keys) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }, [props.pluginOrEntryId, queryClient])

  const closeDialogs = useCallback(() => {
    setInstanceActionMode(null)
    setInstanceDraftId('')
    setIsConfirmDeleteOpen(false)
    setIsConfirmUninstallOpen(false)
  }, [])

  const mutations = usePluginWorkbenchMutations({
    rpcClient,
    pluginOrEntryId: props.pluginOrEntryId,
    detail,
    activeEntry,
    draftConfig: draft.draftConfig,
    notify,
    invalidatePluginQueries,
    onSelectEntryId: selectEntry,
    onPluginUninstalled: props.onPluginUninstalled,
    onSetPreview: setPreviewResult,
    onAfterSaveSync: draft.markPostSaveSync,
    onCloseDialogs: closeDialogs,
  })

  if (detailQuery.isPending) return <PluginWorkbenchLoadingView />

  if (detailQuery.error || !detail) {
    const fallbackCompositeView = props.activeTab
      ? renderStandaloneCompositeTab({
          tabId: props.activeTab,
          rpcClient,
          isReadOnly,
          onSelectTab: selectTab,
          onInspect: props.onInspect,
        })
      : null
    if (fallbackCompositeView !== null) {
      return (
        <div data-testid="plugin-detail-page" className="min-h-full flex flex-col">
          <div className={STANDARD_BODY_CLASS}>{fallbackCompositeView}</div>
        </div>
      )
    }
    return <PluginWorkbenchErrorView error={detailQuery.error} />
  }

  const hasCustomUi =
    detail.manifest.ui.mode !== 'schema' && detail.customConfigEntryUrl !== undefined
  const matchingConfigMcpApp = props.mcpApps?.find(
    (app) =>
      isPluginIdMatchingPackage(app.pluginId, detail.packageName) ||
      app.entryUrl === detail.customConfigEntryUrl,
  )
  const isSandboxedAppBody = activeTabId.startsWith(APP_TAB_PREFIX)

  const openInstanceAction = (mode: 'create' | 'clone'): void => {
    setInstanceDraftId(
      deriveSuggestedEntryId(
        detail.packageName,
        entries.map((entry) => entry.id),
      ),
    )
    setInstanceActionMode((prev) => (prev === mode ? null : mode))
  }

  const handleSubmitInstanceAction = (trimmedId: string): void => {
    if (instanceActionMode === 'clone') {
      mutations.cloneEntryMutation.mutate(trimmedId)
      return
    }
    mutations.createEntryMutation.mutate({
      entryId: trimmedId,
      isEnabled: false,
      config: draft.defaultSchemaConfig,
      isAdditionalDraft: true,
    })
  }

  const handleOpenRuntimeInfo = (): void => {
    props.onInspect?.(`${detail.manifest.displayName} · 运行信息`, {
      版本: detail.version,
      包名: detail.packageName,
      提供的服务: detail.manifest.services.provide,
      依赖的服务: detail.manifest.services.inject,
      可选服务: detail.manifest.services.optional,
    })
  }

  const studioTabItems = tabModel.tabs.map((tab) => ({ id: tab.id, label: tab.label }))
  const workbenchLayoutGroupId = `${WORKBENCH_LAYOUT_GROUP_PREFIX}${detail.packageName}`
  const tabStripNode =
    studioTabItems.length > 1 ? (
      <StudioTabStrip
        items={studioTabItems}
        activeId={activeTabId}
        onSelect={selectTab}
        layoutGroupId={workbenchLayoutGroupId}
        ariaLabel={WORKBENCH_TABS_ARIA_LABEL}
        testId="plugin-workbench-tabs"
      />
    ) : undefined

  return (
    <Tooltip.Provider delayDuration={STUDIO_TOOLTIP_DELAY_MS}>
      <div data-testid="plugin-detail-page" className="min-h-full flex flex-col">
        <WorkbenchHeaderBar
          detail={detail}
          activeEntry={activeEntry}
          isReadOnly={isReadOnly}
          isToggling={mutations.toggleMutation.isPending}
          isReloading={mutations.reloadMutation.isPending}
          onRefresh={() => void detailQuery.refetch()}
          onToggleEnabled={() => {
            if (activeEntry) mutations.toggleMutation.mutate(!activeEntry.enabled)
          }}
          onReload={() => mutations.reloadMutation.mutate()}
          onOpenRuntimeInfo={handleOpenRuntimeInfo}
          onRequestUninstall={() => setIsConfirmUninstallOpen(true)}
          tabStrip={tabStripNode}
        />
        <div className={isSandboxedAppBody ? SANDBOXED_APP_BODY_CLASS : STANDARD_BODY_CLASS}>
          <motion.div
            key={`${detail.packageName}:${activeTabId}`}
            variants={TAB_PANE_VARIANTS}
            initial="hidden"
            animate="visible"
          >
            <WorkbenchTabContent
              activeTabId={activeTabId}
              activeTabDescriptor={activeTabDescriptor}
              detail={detail}
              activeEntry={activeEntry}
              rpcClient={rpcClient}
              isReadOnly={isReadOnly}
              theme={theme}
              shouldAutoOpenLlmSourceForm={shouldAutoOpenLlmSourceForm}
              onSelectTab={selectTab}
              onRequestAddLlmSource={() => {
                setShouldAutoOpenLlmSourceForm(true)
                selectTab(TAB_LLM_SOURCES)
              }}
              onConsumedAutoOpenLlmSource={() => setShouldAutoOpenLlmSourceForm(false)}
              onFilterSaved={invalidatePluginQueries}
              onOpenRoute={props.onOpenRoute}
              onInspect={props.onInspect}
              renderConfigSection={() => (
                <PluginConfigSection
                  detail={detail}
                  entries={entries}
                  activeEntry={activeEntry}
                  isReadOnly={isReadOnly}
                  theme={theme}
                  rpcClient={rpcClient}
                  hasCustomUi={hasCustomUi}
                  isJsonSourceOpen={draft.isJsonSourceOpen}
                  isSchemaFallback={draft.isSchemaFallback}
                  isDirty={draft.isDirty}
                  draftEntryId={draft.draftEntryId}
                  draftConfig={draft.draftConfig}
                  rawJsonText={draft.rawJsonText}
                  jsonParseError={draft.jsonParseError}
                  instanceActionMode={instanceActionMode}
                  instanceDraftId={instanceDraftId}
                  previewResult={previewResult}
                  isCreatingEntry={mutations.createEntryMutation.isPending}
                  isCloningEntry={mutations.cloneEntryMutation.isPending}
                  isSavingConfig={mutations.updateMutation.isPending}
                  isRestarting={mutations.restartMutation.isPending}
                  matchingConfigMcpApp={matchingConfigMcpApp}
                  mcpApps={props.mcpApps}
                  locateRequest={draft.locateRequest}
                  onSelectSection={draft.requestLocateSection}
                  onSelectEntry={(entryId) => selectEntry(entryId)}
                  onOpenInstanceAction={openInstanceAction}
                  onInstanceDraftIdChange={setInstanceDraftId}
                  onSubmitInstanceAction={handleSubmitInstanceAction}
                  onCancelInstanceAction={() => setInstanceActionMode(null)}
                  onDraftEntryIdChange={draft.setDraftEntryId}
                  onCreateFirstEntry={(newId, shouldEnable) =>
                    mutations.createEntryMutation.mutate({
                      entryId: newId,
                      isEnabled: shouldEnable,
                      config: draft.draftConfig,
                    })
                  }
                  onRequestDeleteEntry={() => setIsConfirmDeleteOpen(true)}
                  onOpenJsonSource={draft.openJsonSource}
                  onReturnToForm={draft.handleReturnToForm}
                  onFallbackToSchema={draft.fallbackToSchema}
                  onPreviewImpact={() => mutations.updateMutation.mutate({ isDryRun: true })}
                  onSaveConfig={() => mutations.updateMutation.mutate({ isDryRun: false })}
                  onSaveAndEnable={() =>
                    mutations.updateMutation.mutate({ isDryRun: false, shouldEnable: true })
                  }
                  onRequestRestart={() => mutations.restartMutation.mutate()}
                  onDraftConfigChange={draft.handleDraftConfigChange}
                  onRawJsonChange={draft.handleRawJsonChange}
                  onNotify={notify}
                />
              )}
            />
          </motion.div>
        </div>
        <WorkbenchConfirmDialogs
          packageName={detail.packageName}
          activeEntryId={activeEntry?.id ?? ''}
          isConfirmDeleteOpen={isConfirmDeleteOpen}
          isConfirmUninstallOpen={isConfirmUninstallOpen}
          onCancelDelete={() => setIsConfirmDeleteOpen(false)}
          onConfirmDelete={() => mutations.deleteEntryMutation.mutate()}
          onCancelUninstall={() => setIsConfirmUninstallOpen(false)}
          onConfirmUninstall={() => mutations.uninstallMutation.mutate()}
        />
      </div>
    </Tooltip.Provider>
  )
}
