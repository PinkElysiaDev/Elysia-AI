import type {
  ControlPlanePluginEntryView,
  McpAppManifestEntry,
  PluginsGetDetailOutput,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import * as Tooltip from '@radix-ui/react-tooltip'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'motion/react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog.tsx'
import { STUDIO_TOOLTIP_DELAY_MS } from '../components/StudioShell.tsx'
import type { SchemaFormNotifyFn } from '../components/schema-form/index.ts'
import { StudioTabStrip, useStudioToast } from '../components/ui/index.ts'
import { TAB_PANE_VARIANTS } from '../lib/motion.ts'
import { resolveDefaultTabId, TAB_LLM_SOURCES } from '../lib/plugin-workbench-tabs.ts'
import { isPluginIdMatchingPackage } from '../lib/router.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import {
  APP_TAB_PREFIX,
  buildWorkbenchTabs,
  deriveSuggestedEntryId,
  FULL_WIDTH_TABS,
  JSON_INDENT_SPACES,
  type PreviewImpactState,
  resolvePluginWorkspaceApps,
} from './workbench/helpers.ts'
import { PluginConfigSection } from './workbench/PluginConfigSection.tsx'
import { usePluginWorkbenchMutations } from './workbench/usePluginWorkbenchMutations.ts'
import { WorkbenchHeaderBar } from './workbench/WorkbenchHeader.tsx'
import {
  PluginWorkbenchErrorView,
  PluginWorkbenchLoadingView,
  renderStandaloneCompositeTab,
  WorkbenchTabContent,
} from './workbench/WorkbenchTabContent.tsx'

const EMPTY_CONFIG_JSON = '{}'
const WORKBENCH_LAYOUT_GROUP_ID = 'plugin-workbench'
const CONFIG_ROOT_ERROR_MESSAGE = '配置根节点必须是 JSON 对象'
const JSON_SYNTAX_ERROR_MESSAGE = 'JSON 语法错误'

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
  readonly onSelectEntry?: (entryId: string) => void
  /** Callback invoked when the operator switches workbench tabs. */
  readonly onSelectTab?: (tabId: string) => void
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

function parseDraftConfigJson(
  text: string,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: string } {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: CONFIG_ROOT_ERROR_MESSAGE }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch (error: unknown) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : JSON_SYNTAX_ERROR_MESSAGE,
    }
  }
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
  const setUnsavedDraft = useStudioStore((state) => state.setUnsavedDraft)
  const pushToast = useStudioToast()

  const detailQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginDetail(props.pluginOrEntryId),
    queryFn: ({ signal }) =>
      rpcClient.call('plugins/getDetail', { pluginOrEntryId: props.pluginOrEntryId }, signal),
  })
  const detail = isValidPluginDetailPayload(detailQuery.data) ? detailQuery.data : undefined
  const entries = detail?.entries ?? []

  const [localEntryId, setLocalEntryId] = useState<string | null>(null)
  const [localTabId, setLocalTabId] = useState<string | null>(null)
  const [isJsonSourceOpen, setIsJsonSourceOpen] = useState(false)
  const [isSchemaFallback, setIsSchemaFallback] = useState(false)
  const [draftConfig, setDraftConfig] = useState<Record<string, unknown>>({})
  const [rawJsonText, setRawJsonText] = useState(EMPTY_CONFIG_JSON)
  const [jsonParseError, setJsonParseError] = useState<string | null>(null)
  const [instanceActionMode, setInstanceActionMode] = useState<'create' | 'clone' | null>(null)
  const [instanceDraftId, setInstanceDraftId] = useState('')
  const [isConfirmDeleteOpen, setIsConfirmDeleteOpen] = useState(false)
  const [isConfirmUninstallOpen, setIsConfirmUninstallOpen] = useState(false)
  const [previewResult, setPreviewResult] = useState<PreviewImpactState | null>(null)
  const [shouldAutoOpenLlmSourceForm, setShouldAutoOpenLlmSourceForm] = useState(false)

  const [prevPluginOrEntryId, setPrevPluginOrEntryId] = useState(props.pluginOrEntryId)
  if (prevPluginOrEntryId !== props.pluginOrEntryId) {
    setPrevPluginOrEntryId(props.pluginOrEntryId)
    setLocalEntryId(null)
    setLocalTabId(null)
    setInstanceActionMode(null)
    setIsJsonSourceOpen(false)
    setIsSchemaFallback(false)
    setShouldAutoOpenLlmSourceForm(false)
  }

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

  const isTabControlled = props.onSelectTab !== undefined
  const requestedTab = isTabControlled
    ? (props.activeTab ?? tabModel.defaultTabId)
    : (props.activeTab ?? localTabId ?? tabModel.defaultTabId)
  const activeTabDescriptor =
    tabModel.tabs.find((tab) => tab.id === requestedTab) ??
    tabModel.tabs.find((tab) => tab.id === tabModel.defaultTabId) ??
    tabModel.tabs[0]
  const activeTabId = activeTabDescriptor?.id ?? tabModel.defaultTabId

  const selectEntry = useCallback(
    (entryId: string | null) => {
      if (props.onSelectEntry) {
        if (entryId !== null) props.onSelectEntry(entryId)
        return
      }
      setLocalEntryId(entryId)
    },
    [props.onSelectEntry],
  )
  const selectTab = useCallback(
    (tabId: string) => {
      if (props.onSelectTab) {
        props.onSelectTab(tabId)
        return
      }
      setLocalTabId(tabId)
    },
    [props.onSelectTab],
  )

  const serverConfigSerialized = useMemo(
    () => JSON.stringify(activeEntry?.config ?? {}, null, JSON_INDENT_SPACES),
    [activeEntry?.config],
  )
  const activeEntryId = activeEntry?.id ?? null

  const isDirty = useMemo(() => {
    if (activeEntry === null) return false
    return (
      jsonParseError !== null ||
      JSON.stringify(draftConfig, null, JSON_INDENT_SPACES) !== serverConfigSerialized
    )
  }, [activeEntry, draftConfig, jsonParseError, serverConfigSerialized])

  // Protect in-progress edits from being clobbered by background query refetches on the same entry.
  const prevSyncedEntryIdRef = useRef<string | null>(null)
  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty
  const shouldSyncAfterSaveRef = useRef(false)

  useEffect(() => {
    const isSameEntry = prevSyncedEntryIdRef.current === activeEntryId
    const isPostSaveSync = shouldSyncAfterSaveRef.current
    if (isSameEntry && !isPostSaveSync && isDirtyRef.current) return
    prevSyncedEntryIdRef.current = activeEntryId
    shouldSyncAfterSaveRef.current = false
    setDraftConfig(JSON.parse(serverConfigSerialized) as Record<string, unknown>)
    setRawJsonText(serverConfigSerialized)
    setJsonParseError(null)
    // The applied-impact banner describes the save that triggered this refetch, so keep it.
    if (!isPostSaveSync) setPreviewResult(null)
    if (!isSameEntry) {
      setIsJsonSourceOpen(false)
      setIsSchemaFallback(false)
    }
  }, [activeEntryId, serverConfigSerialized])

  useEffect(() => {
    setUnsavedDraft(isDirty, detail?.manifest.displayName ?? props.pluginOrEntryId)
    return () => setUnsavedDraft(false)
  }, [detail?.manifest.displayName, isDirty, props.pluginOrEntryId, setUnsavedDraft])

  const notify: SchemaFormNotifyFn = useCallback(
    (message, tone = 'info') => {
      pushToast({ message, tone })
    },
    [pushToast],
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
    draftConfig,
    notify,
    invalidatePluginQueries,
    onSelectEntryId: selectEntry,
    onPluginUninstalled: props.onPluginUninstalled,
    onSetPreview: setPreviewResult,
    onAfterSaveSync: () => {
      shouldSyncAfterSaveRef.current = true
    },
    onCloseDialogs: closeDialogs,
  })

  const handleDraftConfigChange = useCallback((next: Record<string, unknown>) => {
    shouldSyncAfterSaveRef.current = false
    setDraftConfig(next)
    setRawJsonText(JSON.stringify(next, null, JSON_INDENT_SPACES))
    setJsonParseError(null)
    setPreviewResult(null)
  }, [])

  const handleRawJsonChange = (text: string): void => {
    shouldSyncAfterSaveRef.current = false
    setRawJsonText(text)
    const parsedResult = parseDraftConfigJson(text)
    if (!parsedResult.ok) {
      setJsonParseError(parsedResult.error)
      return
    }
    setDraftConfig(parsedResult.value)
    setJsonParseError(null)
  }

  const handleReturnToForm = (): void => {
    if (jsonParseError !== null) {
      notify(`当前 JSON 无法解析，请修正后再返回表单：${jsonParseError}`, 'warn')
      return
    }
    setIsJsonSourceOpen(false)
  }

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
          <div className="flex-1 w-full p-4 sm:p-6">{fallbackCompositeView}</div>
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
  const isFullWidthBody = activeTabId.startsWith(APP_TAB_PREFIX) || FULL_WIDTH_TABS.has(activeTabId)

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
    mutations.createEntryMutation.mutate(trimmedId)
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
        />
        {studioTabItems.length > 1 && (
          <StudioTabStrip
            items={studioTabItems}
            activeId={activeTabId}
            onSelect={selectTab}
            layoutGroupId={WORKBENCH_LAYOUT_GROUP_ID}
            ariaLabel="插件工作台标签页"
            testId="plugin-workbench-tabs"
            className="px-6 bg-[var(--studio-surface)]"
          />
        )}
        <div
          className={
            isFullWidthBody ? 'flex-1 w-full p-4 sm:p-6' : 'flex-1 p-6 max-w-5xl w-full mx-auto'
          }
        >
          <AnimatePresence mode="wait">
            <motion.div
              key={activeTabId}
              variants={TAB_PANE_VARIANTS}
              initial="hidden"
              animate="visible"
              exit="exit"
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
                    isJsonSourceOpen={isJsonSourceOpen}
                    isSchemaFallback={isSchemaFallback}
                    isDirty={isDirty}
                    draftConfig={draftConfig}
                    rawJsonText={rawJsonText}
                    jsonParseError={jsonParseError}
                    instanceActionMode={instanceActionMode}
                    instanceDraftId={instanceDraftId}
                    previewResult={previewResult}
                    isCreatingEntry={mutations.createEntryMutation.isPending}
                    isCloningEntry={mutations.cloneEntryMutation.isPending}
                    isSavingConfig={mutations.updateMutation.isPending}
                    isRestarting={mutations.restartMutation.isPending}
                    matchingConfigMcpApp={matchingConfigMcpApp}
                    mcpApps={props.mcpApps}
                    onSelectEntry={selectEntry}
                    onOpenInstanceAction={openInstanceAction}
                    onInstanceDraftIdChange={setInstanceDraftId}
                    onSubmitInstanceAction={handleSubmitInstanceAction}
                    onCancelInstanceAction={() => setInstanceActionMode(null)}
                    onCreateFirstEntry={(newId) => mutations.createEntryMutation.mutate(newId)}
                    onRequestDeleteEntry={() => setIsConfirmDeleteOpen(true)}
                    onOpenJsonSource={() => setIsJsonSourceOpen(true)}
                    onReturnToForm={handleReturnToForm}
                    onFallbackToSchema={() => setIsSchemaFallback(true)}
                    onPreviewImpact={() => mutations.updateMutation.mutate({ dryRun: true })}
                    onSaveConfig={() => mutations.updateMutation.mutate({ dryRun: false })}
                    onRequestRestart={() => mutations.restartMutation.mutate()}
                    onDraftConfigChange={handleDraftConfigChange}
                    onRawJsonChange={handleRawJsonChange}
                    onNotify={notify}
                  />
                )}
              />
            </motion.div>
          </AnimatePresence>
        </div>
        <ConfirmDialog
          isOpen={isConfirmDeleteOpen}
          title={`确认移除实例「${activeEntry?.id ?? ''}」？`}
          description="将从配置中移除该插件实例并停止运行（已安装的插件包不会删除）。"
          confirmLabel="确认移除实例"
          tone="danger"
          onCancel={() => setIsConfirmDeleteOpen(false)}
          onConfirm={() => mutations.deleteEntryMutation.mutate()}
        />
        <ConfirmDialog
          isOpen={isConfirmUninstallOpen}
          title={`确认卸载插件包「${detail.packageName}」？`}
          description="将清理关联配置实例并从本地依赖中卸载该插件包。"
          confirmLabel="确认卸载"
          tone="danger"
          onCancel={() => setIsConfirmUninstallOpen(false)}
          onConfirm={() => mutations.uninstallMutation.mutate()}
        />
      </div>
    </Tooltip.Provider>
  )
}
