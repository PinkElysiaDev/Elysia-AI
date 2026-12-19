import type { McpAppBridgeScope, McpAppManifestEntry } from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import { KeyRound, RefreshCw, Shield } from 'lucide-react'
import { type JSX, useState } from 'react'
import {
  type ControlPlaneRpcClient,
  resolveRuntimeBasePath,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import {
  MCP_APP_IFRAME_SANDBOX,
  McpAppSandbox,
  type McpAppSecurityViolation,
  type McpAppToastPayload,
} from './McpAppSandbox.tsx'

const ONE_TIME_TOKEN_CACHE_MS = 0
const DEFAULT_PANE_TEST_ID_PREFIX = 'mcp-workspace-pane-'
const UNKNOWN_ERROR_MESSAGE = '未知错误'

/** Props accepted by {@link SandboxAppSessionPane}. */
export interface SandboxAppSessionPaneProps {
  /** Registered MCP App descriptor specifying `pluginId`, `appId`, `entryUrl`, and `allowedRpcs`. */
  readonly app: McpAppManifestEntry
  /** Control plane RPC client used to issue short-lived single-app session tokens. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Optional display title overriding `app.title` in the header meta strip. */
  readonly title?: string
  /** Optional theme mode override (defaults to active Studio theme). */
  readonly themeMode?: 'light' | 'dark'
  /** Optional deployment sub-path prefix (defaults to runtime injected base path). */
  readonly basePath?: string
  /** Optional Bot-Aware scope context forwarded during iframe `init` handshake. */
  readonly scope?: McpAppBridgeScope
  /** Whether to show the top metadata strip with sandbox badge and token reissue action. */
  readonly shouldShowMetaStrip?: boolean
  /** Optional initial iframe height in CSS pixels. */
  readonly initialHeightPx?: number
  /** Optional CSS class name applied to the outer container. */
  readonly className?: string
  /** Optional `data-testid` override for the container element. */
  readonly dataTestId?: string
  /** Optional callback receiving validated `ui/toast` requests from the sandbox. */
  readonly onToast?: (toast: McpAppToastPayload) => void
  /** Optional callback receiving validated `ui/open-route` navigation requests. */
  readonly onOpenRoute?: (routePath: string) => void
  /** Optional callback invoked when the sandbox rejects an untrusted or malformed frame. */
  readonly onSecurityViolation?: (violation: McpAppSecurityViolation) => void
}

function formatExpiryClock(expiresAt: number): string {
  return new Date(expiresAt).toLocaleTimeString()
}

function SessionMetaStrip(props: {
  readonly title: string
  readonly app: McpAppManifestEntry
  readonly expiresAt: number | null
  readonly isIssuingToken: boolean
  readonly onReissueToken: () => void
}): JSX.Element {
  return (
    <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 bg-[var(--studio-surface)] studio-hairline-b text-xs">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span className="font-semibold truncate">{props.title}</span>
        <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)]">
          {props.app.pluginId}/{props.app.appId}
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
          RPC 白名单: {props.app.allowedRpcs.length}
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

/**
 * Reusable single-app sandbox session host that requests a one-time `mcpApps/issueSessionToken`
 * credential on demand, handles loading/retry states, and mounts {@link McpAppSandbox}.
 *
 * Shared between `McpAppWorkspace` and plugin workbench `iframe-mcp` tabs.
 *
 * @param props - Target MCP App descriptor, RPC client, theme/routing options, and callbacks.
 * @returns Sandboxed MCP App session pane.
 */
export function SandboxAppSessionPane(props: SandboxAppSessionPaneProps): JSX.Element {
  const storeTheme = useStudioStore((state) => state.theme)
  const themeMode = props.themeMode ?? storeTheme
  const basePath = props.basePath ?? resolveRuntimeBasePath()
  const displayTitle = props.title ?? props.app.title
  const shouldShowMetaStrip = props.shouldShowMetaStrip ?? true
  const [reloadNonce, setReloadNonce] = useState(0)

  const tokenQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.mcpAppSessionToken(
      props.app.pluginId,
      props.app.appId,
      props.app.assetHash,
      reloadNonce,
    ),
    queryFn: ({ signal }) =>
      props.rpcClient.call(
        'mcpApps/issueSessionToken',
        { pluginId: props.app.pluginId, appId: props.app.appId },
        signal,
      ),
    staleTime: ONE_TIME_TOKEN_CACHE_MS,
    gcTime: ONE_TIME_TOKEN_CACHE_MS,
    retry: false,
  })

  const reissueToken = (): void => setReloadNonce((prev) => prev + 1)
  const sandboxKey = `${props.app.pluginId}:${props.app.appId}:${props.app.assetHash}:${String(reloadNonce)}`

  return (
    <div
      className={props.className ? `space-y-3 ${props.className}` : 'space-y-3'}
      data-testid={props.dataTestId ?? `${DEFAULT_PANE_TEST_ID_PREFIX}${props.app.appId}`}
    >
      {shouldShowMetaStrip && (
        <SessionMetaStrip
          title={displayTitle}
          app={props.app}
          expiresAt={tokenQuery.data?.expiresAt ?? null}
          isIssuingToken={tokenQuery.isFetching}
          onReissueToken={reissueToken}
        />
      )}
      {tokenQuery.isPending && (
        <div
          role="status"
          data-testid="mcp-token-loading"
          className="p-6 text-center text-xs text-[var(--studio-ink-muted)]"
        >
          正在为「{displayTitle}」签发一次性单应用沙箱令牌…
        </div>
      )}
      {tokenQuery.isError && (
        <div
          role="alert"
          className="p-3 rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] text-xs flex items-center justify-between gap-3"
        >
          <span>
            签发沙箱会话令牌失败：
            {tokenQuery.error instanceof Error ? tokenQuery.error.message : UNKNOWN_ERROR_MESSAGE}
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
          key={sandboxKey}
          app={props.app}
          themeMode={themeMode}
          scope={props.scope}
          appSessionToken={tokenQuery.data.appSessionToken}
          basePath={basePath}
          initialHeightPx={props.initialHeightPx}
          onToast={props.onToast}
          onOpenRoute={props.onOpenRoute}
          onSecurityViolation={props.onSecurityViolation}
        />
      )}
    </div>
  )
}
