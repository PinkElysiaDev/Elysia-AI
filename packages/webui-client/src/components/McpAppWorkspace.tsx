import type {
  McpAppManifestEntry,
  RpcManifest,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import { AlertTriangle, ExternalLink, RefreshCw, X } from 'lucide-react'
import { type JSX, useEffect, useMemo, useState } from 'react'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import { type ControlPlaneRpcClient, resolveRuntimeBasePath } from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import {
  defaultSlotRegistry,
  type SlotCoreRegistry,
  SlotHost,
  SlotKind,
  type SlotRenderProps,
  SlotScope,
} from '../slots/index.ts'
import type { McpAppSecurityViolation, McpAppToastPayload } from './McpAppSandbox.tsx'
import { SandboxAppSessionPane } from './SandboxAppSessionPane.tsx'
import { StudioButton, type StudioTabItem, StudioTabStrip, useStudioToast } from './ui/index.ts'

/** Keyed `SlotCore` mount point hosting active sandboxed MCP Apps inside the Studio workspace. */
export const MCP_APP_WORKSPACE_SLOT = 'studio.mcpApps' as const

/** List `SlotCore` mount point allowing SDK plugins to contribute custom Studio extension cards. */
export const STUDIO_EXTENSIONS_SLOT = 'studio.extensions' as const

const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const
const DEFAULT_SLOT_SORT_ORDER = Number.MAX_SAFE_INTEGER
const MCP_APP_SLOT_KIND = 'mcp-app'
const MCP_WORKSPACE_TABS_LAYOUT_ID = 'mcp-app-workspace-tabs'
const UNKNOWN_ERROR_TEXT = '未知错误'

/** Props accepted by {@link McpAppWorkspace}. */
export interface McpAppWorkspaceProps {
  /** Strongly typed RPC client used to issue one-time MCP App session tokens on demand. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Latest capability manifest fetched from the server. */
  readonly manifest?: RpcManifest
  /** Whether the initial manifest query is still loading. */
  readonly isLoadingManifest?: boolean
  /** Optional error returned while loading the manifest. */
  readonly manifestError?: unknown
  /** Optional callback to refresh the manifest query. */
  readonly onRefreshManifest?: () => void
  /** Optional handler invoked when a sandboxed extension requests `ui/open-route`. */
  readonly onOpenRoute?: (routePath: string) => void
  /** Optional custom SlotCore registry override (defaults to `defaultSlotRegistry`). */
  readonly registry?: SlotCoreRegistry
  /** Optional deployment sub-path prefix override. */
  readonly basePath?: string
}

interface McpAppWorkspaceEntry {
  readonly key: string
  readonly title: string
  readonly slotId: string
  readonly targetSlot: string
  readonly order: number
  readonly app: McpAppManifestEntry
}

interface McpAppSlotPayload {
  readonly entry: McpAppWorkspaceEntry
  readonly rpcClient: ControlPlaneRpcClient
  readonly theme: 'light' | 'dark'
  readonly basePath: string
  readonly onToast: (toast: McpAppToastPayload) => void
  readonly onOpenRoute?: (routePath: string) => void
  readonly onSecurityViolation: (violation: McpAppSecurityViolation) => void
}

function buildScopedEntityKey(pluginId: string, entityId: string): string {
  return `${pluginId}:${entityId}`
}

function findMatchingMcpSlot(
  app: McpAppManifestEntry,
  mcpSlots: readonly WebuiSlotRegistration[],
): WebuiSlotRegistration | undefined {
  return mcpSlots.find((slot) => slot.pluginId === app.pluginId && slot.mcpAppId === app.appId)
}

function resolveWorkspaceModel(manifest: RpcManifest | undefined): {
  readonly entries: readonly McpAppWorkspaceEntry[]
  readonly orphanSlots: readonly WebuiSlotRegistration[]
  readonly allSlots: readonly WebuiSlotRegistration[]
} {
  if (!manifest) {
    return { entries: [], orphanSlots: [], allSlots: [] }
  }
  const mcpSlots = manifest.slots.filter((slot) => slot.kind === MCP_APP_SLOT_KIND)
  const matchedSlotKeys = new Set<string>()
  const entries: McpAppWorkspaceEntry[] = manifest.mcpApps.map((app) => {
    const matchedSlot = findMatchingMcpSlot(app, mcpSlots)
    if (matchedSlot) {
      matchedSlotKeys.add(buildScopedEntityKey(matchedSlot.pluginId, matchedSlot.slotId))
    }
    return {
      key: buildScopedEntityKey(app.pluginId, app.appId),
      title: matchedSlot?.title || app.title,
      slotId: matchedSlot?.slotId ?? app.appId,
      targetSlot: matchedSlot?.targetSlot ?? MCP_APP_WORKSPACE_SLOT,
      order: matchedSlot?.order ?? DEFAULT_SLOT_SORT_ORDER,
      app,
    }
  })

  entries.sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order
    return left.key.localeCompare(right.key)
  })

  const orphanSlots = mcpSlots.filter(
    (slot) => !matchedSlotKeys.has(buildScopedEntityKey(slot.pluginId, slot.slotId)),
  )
  return { entries, orphanSlots, allSlots: manifest.slots }
}

function McpAppSlotSessionHost(props: SlotRenderProps<McpAppSlotPayload>): JSX.Element {
  const { entry, rpcClient, theme, basePath, onToast, onOpenRoute, onSecurityViolation } =
    props.payload

  return (
    <SandboxAppSessionPane
      app={entry.app}
      rpcClient={rpcClient}
      title={entry.title}
      themeMode={theme}
      basePath={basePath}
      shouldShowMetaStrip={false}
      onToast={onToast}
      onOpenRoute={onOpenRoute}
      onSecurityViolation={onSecurityViolation}
    />
  )
}

function useRegisterWorkspaceMcpSlots(
  entries: readonly McpAppWorkspaceEntry[],
  registry: SlotCoreRegistry,
): void {
  useEffect(() => {
    const disposers = entries.map((entry) =>
      registry.register<McpAppSlotPayload>({
        pluginId: entry.app.pluginId,
        slotId: entry.slotId,
        assetHash: entry.app.assetHash,
        targetSlot: MCP_APP_WORKSPACE_SLOT,
        kind: SlotKind.KEYED,
        matchKey: entry.key,
        scope: SlotScope.ROOT,
        order: entry.order,
        component: McpAppSlotSessionHost,
      }),
    )
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, [entries, registry])
}

function SecurityViolationAlert(props: {
  readonly violation: McpAppSecurityViolation | null
  readonly onDismissViolation: () => void
}): JSX.Element | null {
  if (!props.violation) return null
  return (
    <div
      role="alert"
      className={`flex items-center justify-between gap-2 px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger}`}
    >
      <span className="studio-mono">扩展安全拦截：{props.violation.detail}</span>
      <StudioButton
        variant="danger-ghost"
        size="xs"
        isIconOnly
        icon={X}
        aria-label="关闭安全拦截提示"
        onClick={props.onDismissViolation}
      />
    </div>
  )
}

function RegisteredSlotsOverview(props: {
  readonly slots: readonly WebuiSlotRegistration[]
  readonly orphanSlots: readonly WebuiSlotRegistration[]
}): JSX.Element | null {
  if (props.slots.length === 0) return null
  return (
    <section className="px-6 py-4 space-y-2.5 studio-hairline-t">
      <h2 className="studio-overline flex items-center gap-1.5">
        <ExternalLink className="w-3.5 h-3.5" />
        已注册扩展视图 ({props.slots.length})
      </h2>
      {props.orphanSlots.length > 0 && (
        <div
          role="alert"
          className={`px-3 py-2 text-xs rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.warn} flex items-center gap-2`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>有 {props.orphanSlots.length} 个扩展视图未能匹配到所属应用，已自动跳过。</span>
        </div>
      )}
      <div className="studio-crystal divide-y divide-[var(--studio-hairline)] overflow-hidden">
        {props.slots.map((slot) => (
          <div
            key={`${slot.pluginId}:${slot.slotId}:${slot.assetHash}`}
            className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <div className="min-w-0">
              <span className="font-medium">{slot.title}</span>
              <span className="ml-2 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
                {slot.pluginId}
              </span>
            </div>
            <span className="px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] text-[11px] text-[var(--studio-ink-secondary)]">
              {slot.kind === MCP_APP_SLOT_KIND ? '独立扩展页' : '面板组件'}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

function ActiveMcpAppStage(props: {
  readonly entries: readonly McpAppWorkspaceEntry[]
  readonly activeEntry: McpAppWorkspaceEntry | null
  readonly isLoadingManifest: boolean
  readonly violation: McpAppSecurityViolation | null
  readonly slotPayload: McpAppSlotPayload | null
  readonly registry: SlotCoreRegistry
  readonly onRefreshManifest?: () => void
  readonly onSelectKey: (key: string) => void
  readonly onDismissViolation: () => void
}): JSX.Element {
  if (props.entries.length === 0) {
    return (
      <div className="px-6 py-10 space-y-3 text-center text-xs text-[var(--studio-ink-muted)]">
        <p>
          {props.isLoadingManifest
            ? '正在加载扩展列表…'
            : '暂无可用的插件扩展界面。安装提供扩展界面的插件后，将在此展示。'}
        </p>
        {props.onRefreshManifest && (
          <StudioButton
            variant="secondary"
            size="xs"
            icon={RefreshCw}
            onClick={props.onRefreshManifest}
          >
            刷新
          </StudioButton>
        )}
      </div>
    )
  }

  const tabItems: readonly StudioTabItem[] = props.entries.map((entry) => ({
    id: entry.key,
    label: entry.title,
  }))

  return (
    <div className="flex-1 flex flex-col">
      <div className="px-6 flex flex-wrap items-center justify-between gap-2 studio-hairline-b bg-transparent">
        <StudioTabStrip
          items={tabItems}
          activeId={props.activeEntry?.key ?? ''}
          onSelect={props.onSelectKey}
          layoutGroupId={MCP_WORKSPACE_TABS_LAYOUT_ID}
          ariaLabel="已注册扩展标签页"
          className="!border-b-0 flex-1 min-w-0"
        />
        {props.onRefreshManifest && (
          <StudioButton
            variant="ghost"
            size="xs"
            icon={RefreshCw}
            onClick={props.onRefreshManifest}
            className="shrink-0"
          >
            刷新
          </StudioButton>
        )}
      </div>
      <div className="p-6 space-y-3 flex-1">
        <SecurityViolationAlert
          violation={props.violation}
          onDismissViolation={props.onDismissViolation}
        />
        {props.activeEntry && props.slotPayload && (
          <SlotHost<McpAppSlotPayload>
            targetSlot={MCP_APP_WORKSPACE_SLOT}
            kind={SlotKind.KEYED}
            matchKey={props.activeEntry.key}
            context={ROOT_SLOT_CONTEXT}
            registry={props.registry}
            fallback={
              <div className="p-6 text-center text-xs text-[var(--studio-ink-muted)]">
                正在加载扩展界面…
              </div>
            }
            payload={props.slotPayload}
          />
        )}
      </div>
    </div>
  )
}

/**
 * Dynamic Extension Studio Workspace consuming the manifest, issuing one-time
 * session credentials on demand, and mounting isolated `<McpAppSandbox />` frames.
 *
 * @param props - Manifest data, RPC client, optional SlotCore registry, and navigation callback.
 * @returns Borderless Studio extension workspace.
 */
export function McpAppWorkspace(props: McpAppWorkspaceProps): JSX.Element {
  const registry = props.registry ?? defaultSlotRegistry
  const theme = useStudioStore((state) => state.theme)
  const toast = useStudioToast()
  const basePath = props.basePath ?? resolveRuntimeBasePath()
  const { entries, orphanSlots, allSlots } = useMemo(
    () => resolveWorkspaceModel(props.manifest),
    [props.manifest],
  )
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [violation, setViolation] = useState<McpAppSecurityViolation | null>(null)

  useRegisterWorkspaceMcpSlots(entries, registry)

  const activeEntry = entries.find((item) => item.key === selectedKey) ?? entries[0] ?? null
  const slotPayload: McpAppSlotPayload | null = activeEntry
    ? {
        entry: activeEntry,
        rpcClient: props.rpcClient,
        theme,
        basePath,
        onToast: (payload) => toast({ tone: payload.tone, message: payload.message }),
        onOpenRoute: props.onOpenRoute,
        onSecurityViolation: setViolation,
      }
    : null

  return (
    <div className="min-h-full flex flex-col">
      {props.manifestError !== undefined && props.manifestError !== null && (
        <div
          role="alert"
          className="px-6 py-3 bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs studio-hairline-b"
        >
          加载扩展列表失败：{extractErrorMessage(props.manifestError, UNKNOWN_ERROR_TEXT)}
        </div>
      )}
      <ActiveMcpAppStage
        entries={entries}
        activeEntry={activeEntry}
        isLoadingManifest={Boolean(props.isLoadingManifest)}
        violation={violation}
        slotPayload={slotPayload}
        registry={registry}
        onRefreshManifest={props.onRefreshManifest}
        onSelectKey={setSelectedKey}
        onDismissViolation={() => setViolation(null)}
      />
      <RegisteredSlotsOverview slots={allSlots} orphanSlots={orphanSlots} />
      <section className="px-6 py-4 studio-hairline-t">
        <SlotHost
          targetSlot={STUDIO_EXTENSIONS_SLOT}
          kind={SlotKind.LIST}
          context={ROOT_SLOT_CONTEXT}
          registry={registry}
        />
      </section>
    </div>
  )
}
