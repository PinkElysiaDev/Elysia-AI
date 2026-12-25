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
import type { WorkbenchTabDescriptor } from './helpers.ts'

const PLUGIN_NOT_FOUND_FALLBACK = '未找到该插件'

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
      data-testid="plugin-detail-page"
      className={`${STUDIO_PAGE_MAX_WIDTH_CLASS} py-12 flex items-center justify-center gap-2 text-xs text-[var(--studio-ink-muted)]`}
    >
      <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
      正在加载插件…
    </div>
  )
}

/** Error alert rendered when plugin detail lookup fails without a composite tab fallback. */
export function PluginWorkbenchErrorView(props: { readonly error: unknown }): JSX.Element {
  return (
    <div data-testid="plugin-detail-page" className={`${STUDIO_PAGE_MAX_WIDTH_CLASS} py-6`}>
      <div
        role="alert"
        className="p-4 rounded-[var(--studio-radius-md)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
      >
        加载插件失败：{extractErrorMessage(props.error, PLUGIN_NOT_FOUND_FALLBACK)}
      </div>
    </div>
  )
}
