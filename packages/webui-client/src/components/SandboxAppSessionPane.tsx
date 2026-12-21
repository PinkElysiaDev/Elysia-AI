import type { McpAppBridgeScope, McpAppManifestEntry } from '@elysia-ai/webui/contracts'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { type JSX, useState } from 'react'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  resolveRuntimeBasePath,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'
import {
  McpAppSandbox,
  type McpAppSecurityViolation,
  type McpAppToastPayload,
} from './McpAppSandbox.tsx'
import { StudioButton } from './ui/index.ts'

const ONE_TIME_TOKEN_CACHE_MS = 0
const INITIAL_RELOAD_NONCE = 0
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
  /** Whether to show the top metadata strip with title and reconnect action. */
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

function SessionMetaStrip(props: {
  readonly title: string
  readonly isIssuingToken: boolean
  readonly onReissueToken: () => void
}): JSX.Element {
  return (
    <div className="px-1 pb-2 flex items-center justify-between gap-3 studio-hairline-b text-xs">
      <span className="font-semibold truncate">{props.title}</span>
      <StudioButton
        variant="ghost"
        size="xs"
        icon={RefreshCw}
        isLoading={props.isIssuingToken}
        onClick={props.onReissueToken}
      >
        重新连接
      </StudioButton>
    </div>
  )
}

/**
 * Reusable single-app sandbox session host that requests a one-time session
 * credential on demand, handles loading/retry states, and mounts {@link McpAppSandbox}.
 *
 * @param props - Target extension descriptor, RPC client, theme/routing options, and callbacks.
 * @returns Sandboxed extension session pane.
 */
export function SandboxAppSessionPane(props: SandboxAppSessionPaneProps): JSX.Element {
  const storeTheme = useStudioStore((state) => state.theme)
  const themeMode = props.themeMode ?? storeTheme
  const basePath = props.basePath ?? resolveRuntimeBasePath()
  const displayTitle = props.title ?? props.app.title
  const shouldShowMetaStrip = props.shouldShowMetaStrip ?? true
  const [reloadNonce, setReloadNonce] = useState(INITIAL_RELOAD_NONCE)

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
          isIssuingToken={tokenQuery.isFetching}
          onReissueToken={reissueToken}
        />
      )}
      {tokenQuery.isPending && (
        <div
          aria-live="polite"
          data-testid="mcp-token-loading"
          className="p-6 text-center text-xs text-[var(--studio-ink-muted)]"
        >
          正在加载「{displayTitle}」…
        </div>
      )}
      {tokenQuery.isError && (
        <div
          role="alert"
          className={`p-3 rounded-[var(--studio-radius-sm)] border ${STUDIO_TONE_CLASSES.danger} text-xs flex items-center justify-between gap-3`}
        >
          <span>
            加载扩展界面失败：{extractErrorMessage(tokenQuery.error, UNKNOWN_ERROR_MESSAGE)}
          </span>
          <StudioButton variant="secondary" size="xs" onClick={reissueToken}>
            重试
          </StudioButton>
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
