import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { Loader2 } from 'lucide-react'
import type { JSX } from 'react'
import { McpInspectorPanel } from '../../components/McpInspectorPanel.tsx'
import { PluginScopeFilterPanel } from '../../components/PluginScopeFilterPanel.tsx'
import { SandboxAppSessionPane } from '../../components/SandboxAppSessionPane.tsx'
import { STUDIO_PAGE_MAX_WIDTH_CLASS } from '../../components/ui/index.ts'
import { extractErrorMessage } from '../../lib/display-labels.ts'
import {
  TAB_CHANNELS,
  TAB_CONFIG,
  TAB_FILTERS,
  TAB_INSPECTOR,
  TAB_LLM_MODELS,
  TAB_LLM_PROTOCOLS,
  TAB_LLM_SOURCES,
  TAB_MEMORY,
  TAB_PERMISSIONS,
  TAB_SCOPE,
  TAB_SUPER_AGENT_AUTOMATIONS,
  TAB_SUPER_AGENT_TOWER,
} from '../../lib/plugin-workbench-tabs.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import { ChannelsPage } from '../ChannelsPage.tsx'
import { FiltersPage } from '../FiltersPage.tsx'
import {
  LlmModelsOverviewPane,
  LlmProtocolDesignerPane,
  LlmSourcesManagerPane,
} from '../llm/index.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { PermissionsPage } from '../PermissionsPage.tsx'
import { SuperAgentWorkbenchPane } from '../super-agent/SuperAgentWorkbenchPane.tsx'
import type { WorkbenchTabDescriptor } from './helpers.ts'

const ACTIVE_ENTRY_STATUS = 'active'
const PLUGIN_DETAIL_PAGE_TEST_ID = 'plugin-detail-page'
const PLUGIN_NOT_FOUND_FALLBACK = '未找到该插件'
const LOADING_PLUGIN_LABEL = '正在加载插件…'
const LOAD_PLUGIN_ERROR_PREFIX = '加载插件失败：'

/** Render built-in composite tabs owned by `runtime`, `mcp`, and `memory` plugins. */
export function renderStandaloneCompositeTab(params: {
  readonly tabId: string
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly onSelectTab: (tabId: string) => void
  readonly onInspect?: (title: string, payload: unknown) => void
}): JSX.Element | null {
  if (params.tabId === TAB_FILTERS) {
    return <FiltersPage rpcClient={params.rpcClient} isReadOnly={params.isReadOnly} />
  }
  if (params.tabId === TAB_PERMISSIONS) {
    return <PermissionsPage rpcClient={params.rpcClient} isReadOnly={params.isReadOnly} />
  }
  if (params.tabId === TAB_CHANNELS) {
    return (
      <ChannelsPage
        rpcClient={params.rpcClient}
        isReadOnly={params.isReadOnly}
        onInspect={params.onInspect}
      />
    )
  }
  if (params.tabId === TAB_INSPECTOR) {
    return (
      <McpInspectorPanel
        rpcClient={params.rpcClient}
        isReadOnly={params.isReadOnly}
        onSwitchToConfigTab={() => params.onSelectTab(TAB_CONFIG)}
      />
    )
  }
  if (params.tabId === TAB_MEMORY) {
    return <MemoryPage rpcClient={params.rpcClient} isReadOnly={params.isReadOnly} />
  }
  return null
}

/** Dispatch the active workbench tab to its composite view, scope editor, sandboxed app, or config pane. */
export function WorkbenchTabContent(props: {
  readonly activeTabId: string
  readonly activeTabDescriptor?: WorkbenchTabDescriptor
  readonly detail: PluginsGetDetailOutput
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly shouldAutoOpenLlmSourceForm?: boolean
  readonly onSelectTab: (tabId: string) => void
  readonly onRequestAddLlmSource?: () => void
  readonly onConsumedAutoOpenLlmSource?: () => void
  readonly onFilterSaved: () => void
  readonly onOpenRoute?: (route: string) => void
  readonly onInspect?: (title: string, payload: unknown) => void
  readonly renderConfigSection: () => JSX.Element
}): JSX.Element {
  if (props.activeTabId === TAB_LLM_MODELS) {
    return (
      <LlmModelsOverviewPane
        rpcClient={props.rpcClient}
        isReadOnly={props.isReadOnly}
        onNavigateSources={() => props.onSelectTab(TAB_LLM_SOURCES)}
        onRequestAddSource={
          props.onRequestAddLlmSource ?? (() => props.onSelectTab(TAB_LLM_SOURCES))
        }
      />
    )
  }
  if (props.activeTabId === TAB_LLM_SOURCES) {
    return (
      <LlmSourcesManagerPane
        rpcClient={props.rpcClient}
        isReadOnly={props.isReadOnly}
        shouldAutoOpenNewForm={props.shouldAutoOpenLlmSourceForm}
        onConsumedAutoOpen={props.onConsumedAutoOpenLlmSource}
      />
    )
  }
  if (props.activeTabId === TAB_LLM_PROTOCOLS) {
    return <LlmProtocolDesignerPane rpcClient={props.rpcClient} isReadOnly={props.isReadOnly} />
  }
  if (
    props.activeTabId === TAB_SUPER_AGENT_TOWER ||
    props.activeTabId === TAB_SUPER_AGENT_AUTOMATIONS
  ) {
    return (
      <SuperAgentWorkbenchPane
        mode={props.activeTabId === TAB_SUPER_AGENT_TOWER ? 'tower' : 'automations'}
        rpcClient={props.rpcClient}
        isReadOnly={props.isReadOnly}
        isPluginActive={props.activeEntry?.status === ACTIVE_ENTRY_STATUS}
        onOpenRoute={props.onOpenRoute}
      />
    )
  }
  const compositeView = renderStandaloneCompositeTab({
    tabId: props.activeTabId,
    rpcClient: props.rpcClient,
    isReadOnly: props.isReadOnly,
    onSelectTab: props.onSelectTab,
    onInspect: props.onInspect,
  })
  if (compositeView !== null) return compositeView
  if (props.activeTabId === TAB_SCOPE && props.activeEntry !== null) {
    return (
      <PluginScopeFilterPanel
        key={props.activeEntry.id}
        entry={props.activeEntry}
        expectedRev={props.detail.rev}
        rpcClient={props.rpcClient}
        isReadOnly={props.isReadOnly}
        onFilterSaved={props.onFilterSaved}
      />
    )
  }
  if (props.activeTabDescriptor?.mcpApp) {
    return (
      <SandboxAppSessionPane
        app={props.activeTabDescriptor.mcpApp}
        rpcClient={props.rpcClient}
        themeMode={props.theme}
        shouldShowMetaStrip={false}
        onOpenRoute={props.onOpenRoute}
      />
    )
  }
  return props.renderConfigSection()
}

/** Loading indicator rendered while fetching `plugins/getDetail`. */
export function PluginWorkbenchLoadingView(): JSX.Element {
  return (
    <div
      data-testid={PLUGIN_DETAIL_PAGE_TEST_ID}
      className={`${STUDIO_PAGE_MAX_WIDTH_CLASS} py-12 flex items-center justify-center gap-2 text-xs text-[var(--studio-ink-muted)]`}
    >
      <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
      {LOADING_PLUGIN_LABEL}
    </div>
  )
}

/** Error alert rendered when plugin detail lookup fails without a composite tab fallback. */
export function PluginWorkbenchErrorView(props: { readonly error: unknown }): JSX.Element {
  return (
    <div data-testid={PLUGIN_DETAIL_PAGE_TEST_ID} className={`${STUDIO_PAGE_MAX_WIDTH_CLASS} py-6`}>
      <div
        role="alert"
        className="p-4 rounded-[var(--studio-radius-md)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
      >
        {LOAD_PLUGIN_ERROR_PREFIX}
        {extractErrorMessage(props.error, PLUGIN_NOT_FOUND_FALLBACK)}
      </div>
    </div>
  )
}
