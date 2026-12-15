import type {
  McpAppManifestEntry,
  RpcManifest,
  WebuiSlotRegistration,
} from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Blocks, ExternalLink, KeyRound, RefreshCw, Shield, X } from 'lucide-react'
import { type JSX, useEffect, useMemo, useState } from 'react'
import {
  type ControlPlaneRpcClient,
  resolveRuntimeBasePath,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import {
  defaultSlotRegistry,
  type SlotCoreRegistry,
  SlotHost,
  SlotKind,
  type SlotRenderProps,
  SlotScope,
} from '../slots/index.ts'
import {
  MCP_APP_IFRAME_SANDBOX,
  McpAppSandbox,
  type McpAppSecurityViolation,
  type McpAppToastPayload,
} from './McpAppSandbox.tsx'

/** Keyed `SlotCore` mount point hosting active sandboxed MCP Apps inside the Studio workspace. */
export const MCP_APP_WORKSPACE_SLOT = 'studio.mcpApps' as const

/** List `SlotCore` mount point allowing SDK plugins to contribute custom Studio extension cards. */
export const STUDIO_EXTENSIONS_SLOT = 'studio.extensions' as const

const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const
const DEFAULT_SLOT_SORT_ORDER = Number.MAX_SAFE_INTEGER

/** Props accepted by {@link McpAppWorkspace}. */
export interface McpAppWorkspaceProps {
  /** Strongly typed RPC client used to issue one-time MCP App session tokens on demand. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Latest capability self-awareness manifest fetched from `GET /api/manifest`. */
  readonly manifest?: RpcManifest
  /** Whether the initial manifest query is still loading. */
  readonly isLoadingManifest?: boolean
  /** Optional error returned while loading `GET /api/manifest`. */
  readonly manifestError?: unknown
  /** Optional callback to refresh the manifest query. */
  readonly onRefreshManifest?: () => void
  /** Optional handler invoked when a sandboxed MCP App requests `ui/open-route`. */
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

function buildAppKey(pluginId: string, appId: string): string {
  return `${pluginId}:${appId}`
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
  const mcpSlots = manifest.slots.filter((slot) => slot.kind === 'mcp-app')
  const matchedSlotKeys = new Set<string>()
  const entries: McpAppWorkspaceEntry[] = manifest.mcpApps.map((app) => {
    const matchedSlot = findMatchingMcpSlot(app, mcpSlots)
    if (matchedSlot) {
      matchedSlotKeys.add(`${matchedSlot.pluginId}:${matchedSlot.slotId}`)
    }
    return {
      key: buildAppKey(app.pluginId, app.appId),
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
    (slot) => !matchedSlotKeys.has(`${slot.pluginId}:${slot.slotId}`),
  )
  return { entries, orphanSlots, allSlots: manifest.slots }
}

function formatExpiryClock(expiresAt: number): string {
  return new Date(expiresAt).toLocaleTimeString()
}

function McpAppMetaStrip(props: {
  readonly entry: McpAppWorkspaceEntry
  readonly expiresAt: number | null
  readonly isIssuingToken: boolean
  readonly onReissueToken: () => void
}): JSX.Element {
  const { entry } = props
  return (
    <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 bg-[var(--studio-surface)] studio-hairline-b text-xs">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span className="font-semibold truncate">{entry.title}</span>
        <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)]">
          {entry.app.pluginId}/{entry.app.appId}
        </span>
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)] studio-mono text-[10px]">
          <Shield className="w-3 h-3" />
          sandbox=&quot;{MCP_APP_IFRAME_SANDBOX}&quot;
        </span>
        {props.expiresAt !== null && (
          <span className="inline-flex items-center gap-1 text-[11px] studio-mono text-[var(--studio-ink-muted)]">
            <KeyRound className="w-3 h-3" />
            一次性令牌有效至 {formatExpiryClock(props.expiresAt)}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[11px] studio-mono text-[var(--studio-ink-muted)]">
          RPC 白名单: {entry.app.allowedRpcs.length}
        </span>
        <button
          type="button"
          disabled={props.isIssuingToken}
          onClick={props.onReissueToken}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          重新签发令牌
        </button>
      </div>
    </div>
  )
}

function McpAppSlotSessionHost(props: SlotRenderProps<McpAppSlotPayload>): JSX.Element {
  const { entry, rpcClient, theme, basePath, onToast, onOpenRoute, onSecurityViolation } =
    props.payload
  const [reloadNonce, setReloadNonce] = useState(0)

  const tokenQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.mcpAppSessionToken(
      entry.app.pluginId,
      entry.app.appId,
      entry.app.assetHash,
      reloadNonce,
    ),
    queryFn: ({ signal }) =>
      rpcClient.call(
        'mcpApps/issueSessionToken',
        { pluginId: entry.app.pluginId, appId: entry.app.appId },
        signal,
      ),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })

  const reissueToken = (): void => setReloadNonce((prev) => prev + 1)

  return (
    <div className="space-y-3" data-testid={`mcp-workspace-pane-${entry.app.appId}`}>
      <McpAppMetaStrip
        entry={entry}
        expiresAt={tokenQuery.data?.expiresAt ?? null}
        isIssuingToken={tokenQuery.isFetching}
        onReissueToken={reissueToken}
      />
      {tokenQuery.isPending && (
        <div
          role="status"
          data-testid="mcp-token-loading"
          className="p-6 text-center text-xs text-[var(--studio-ink-muted)]"
        >
          正在为「{entry.title}」签发一次性单应用沙箱令牌…
        </div>
      )}
      {tokenQuery.isError && (
        <div
          role="alert"
          className="p-3 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs flex items-center justify-between gap-3"
        >
          <span>
            签发沙箱会话令牌失败：
            {tokenQuery.error instanceof Error ? tokenQuery.error.message : '未知错误'}
          </span>
          <button
            type="button"
            onClick={reissueToken}
            className="px-2 py-1 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] cursor-pointer shrink-0"
          >
            重试签发
          </button>
        </div>
      )}
      {tokenQuery.data && (
        <McpAppSandbox
          key={`${entry.key}:${entry.app.assetHash}:${String(reloadNonce)}`}
          app={entry.app}
          themeMode={theme}
          appSessionToken={tokenQuery.data.appSessionToken}
          basePath={basePath}
          onToast={onToast}
          onOpenRoute={onOpenRoute}
          onSecurityViolation={onSecurityViolation}
        />
      )}
    </div>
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

function WorkspaceToastBar(props: {
  readonly toast: McpAppToastPayload | null
  readonly violation: McpAppSecurityViolation | null
  readonly onDismissToast: () => void
  readonly onDismissViolation: () => void
}): JSX.Element | null {
  if (!props.toast && !props.violation) return null
  return (
    <div className="space-y-1.5">
      {props.toast && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)]"
        >
          <span>
            [{props.toast.tone}] {props.toast.message}
          </span>
          <button
            type="button"
            aria-label="关闭扩展提示"
            onClick={props.onDismissToast}
            className="p-0.5 cursor-pointer"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}
      {props.violation && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 px-3 py-2 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]"
        >
          <span className="studio-mono">
            沙箱安全拦截 ({props.violation.reason})：{props.violation.detail}
          </span>
          <button
            type="button"
            aria-label="关闭安全拦截提示"
            onClick={props.onDismissViolation}
            className="p-0.5 cursor-pointer"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}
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
      <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] flex items-center gap-1.5">
        <ExternalLink className="w-3.5 h-3.5" />
        Manifest 已注册 UI 槽位 ({props.slots.length})
      </h2>
      {props.orphanSlots.length > 0 && (
        <div
          role="alert"
          className="px-3 py-2 text-xs rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)] flex items-center gap-2"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>
            发现 {props.orphanSlots.length} 个未匹配到已注册 MCP App 的 `kind: &apos;mcp-app&apos;`
            槽位，已自动跳过挂载。
          </span>
        </div>
      )}
      <div className="divide-y divide-[var(--studio-hairline)] border border-[var(--studio-hairline)] rounded bg-[var(--studio-surface)]">
        {props.slots.map((slot) => (
          <div
            key={`${slot.pluginId}:${slot.slotId}:${slot.assetHash}`}
            className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <div className="min-w-0">
              <span className="font-medium">{slot.title}</span>
              <span className="ml-2 studio-mono text-[11px] text-[var(--studio-ink-muted)]">
                {slot.pluginId}:{slot.slotId}
              </span>
            </div>
            <div className="flex items-center gap-2 studio-mono text-[11px] text-[var(--studio-ink-secondary)]">
              <span>target: {slot.targetSlot}</span>
              <span className="px-1.5 py-0.5 rounded border border-[var(--studio-hairline)]">
                {slot.kind}
              </span>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

function McpAppTabStrip(props: {
  readonly entries: readonly McpAppWorkspaceEntry[]
  readonly activeKey: string | null
  readonly onSelectKey: (key: string) => void
}): JSX.Element {
  return (
    <div
      role="tablist"
      aria-label="已注册 MCP App 扩展标签页"
      className="px-6 pt-3 flex flex-wrap items-center gap-1.5 studio-hairline-b bg-[var(--studio-surface)]"
    >
      {props.entries.map((entry) => {
        const isSelected = entry.key === props.activeKey
        return (
          <button
            key={entry.key}
            type="button"
            role="tab"
            aria-selected={isSelected}
            onClick={() => props.onSelectKey(entry.key)}
            className={`px-3 py-2 text-xs rounded-t border-b-2 transition-colors cursor-pointer ${
              isSelected
                ? 'border-[var(--studio-accent)] text-[var(--studio-accent-ink)] font-medium bg-[var(--studio-accent-soft)]'
                : 'border-transparent text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)]'
            }`}
          >
            <span>{entry.title}</span>
            <span className="ml-1.5 studio-mono text-[10px] text-[var(--studio-ink-muted)]">
              {entry.app.pluginId}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function WorkspaceHeaderSection(props: { readonly onRefreshManifest?: () => void }): JSX.Element {
  return (
    <section className="px-6 py-4 flex flex-wrap items-center justify-between gap-3 bg-[var(--studio-surface)]">
      <div className="space-y-0.5">
        <h2 className="text-sm font-semibold flex items-center gap-1.5">
          <Blocks className="w-4 h-4 text-[var(--studio-accent)]" />
          扩展工作区 · MCP Apps &amp; SlotCore
        </h2>
        <p className="text-xs text-[var(--studio-ink-muted)]">
          基于 `GET /api/manifest` 按需签发一次性单应用令牌，严格以
          `sandbox=&quot;allow-scripts&quot;` 不透明隔离源挂载扩展视图。
        </p>
      </div>
      {props.onRefreshManifest && (
        <button
          type="button"
          onClick={props.onRefreshManifest}
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          刷新 Manifest
        </button>
      )}
    </section>
  )
}

function ActiveMcpAppStage(props: {
  readonly entries: readonly McpAppWorkspaceEntry[]
  readonly activeEntry: McpAppWorkspaceEntry | null
  readonly isLoadingManifest: boolean
  readonly toast: McpAppToastPayload | null
  readonly violation: McpAppSecurityViolation | null
  readonly slotPayload: McpAppSlotPayload | null
  readonly registry: SlotCoreRegistry
  readonly onSelectKey: (key: string) => void
  readonly onDismissToast: () => void
  readonly onDismissViolation: () => void
}): JSX.Element {
  if (props.entries.length === 0) {
    return (
      <div className="px-6 py-10 text-center text-xs text-[var(--studio-ink-muted)]">
        {props.isLoadingManifest
          ? '正在加载系统能力清单 (/api/manifest)…'
          : '当前没有已注册的 MCP App 扩展工作区。安装提供 MCP App 的插件后将自动出现在此标签栏。'}
      </div>
    )
  }
  return (
    <div className="flex-1 flex flex-col">
      <McpAppTabStrip
        entries={props.entries}
        activeKey={props.activeEntry?.key ?? null}
        onSelectKey={props.onSelectKey}
      />
      <div className="p-6 space-y-3 flex-1">
        <WorkspaceToastBar
          toast={props.toast}
          violation={props.violation}
          onDismissToast={props.onDismissToast}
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
                正在挂载 MCP App 槽位…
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
 * Dynamic Extension Studio Workspace consuming `GET /api/manifest`, issuing one-time
 * `mcpApps/issueSessionToken` credentials on demand, and mounting sandboxed `<McpAppSandbox />`
 * iframes through `SlotCore` + `SlotErrorBoundary` isolation.
 *
 * @param props - Manifest data, RPC client, optional SlotCore registry, and navigation callback.
 * @returns Borderless Studio extension workspace.
 */
export function McpAppWorkspace(props: McpAppWorkspaceProps): JSX.Element {
  const registry = props.registry ?? defaultSlotRegistry
  const theme = useStudioStore((state) => state.theme)
  const basePath = props.basePath ?? resolveRuntimeBasePath()
  const { entries, orphanSlots, allSlots } = useMemo(
    () => resolveWorkspaceModel(props.manifest),
    [props.manifest],
  )
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [toast, setToast] = useState<McpAppToastPayload | null>(null)
  const [violation, setViolation] = useState<McpAppSecurityViolation | null>(null)

  useRegisterWorkspaceMcpSlots(entries, registry)

  const activeEntry = entries.find((item) => item.key === selectedKey) ?? entries[0] ?? null
  const slotPayload: McpAppSlotPayload | null = activeEntry
    ? {
        entry: activeEntry,
        rpcClient: props.rpcClient,
        theme,
        basePath,
        onToast: setToast,
        onOpenRoute: props.onOpenRoute,
        onSecurityViolation: setViolation,
      }
    : null

  return (
    <div className="min-h-full flex flex-col divide-y divide-[var(--studio-hairline)]">
      <WorkspaceHeaderSection onRefreshManifest={props.onRefreshManifest} />
      {props.manifestError !== undefined && props.manifestError !== null && (
        <div
          role="alert"
          className="px-6 py-3 bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs"
        >
          加载 `/api/manifest` 失败：
          {props.manifestError instanceof Error ? props.manifestError.message : '未知错误'}
        </div>
      )}
      <ActiveMcpAppStage
        entries={entries}
        activeEntry={activeEntry}
        isLoadingManifest={Boolean(props.isLoadingManifest)}
        toast={toast}
        violation={violation}
        slotPayload={slotPayload}
        registry={registry}
        onSelectKey={setSelectedKey}
        onDismissToast={() => setToast(null)}
        onDismissViolation={() => setViolation(null)}
      />
      <RegisteredSlotsOverview slots={allSlots} orphanSlots={orphanSlots} />
      <section className="px-6 py-4">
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
