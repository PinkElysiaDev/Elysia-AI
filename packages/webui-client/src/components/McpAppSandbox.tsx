import type { McpAppBridgeScope, McpAppManifestEntry } from '@elysia-ai/webui/contracts'
import { type JSX, useEffect, useMemo, useRef, useState } from 'react'
import { STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import {
  type BridgeSessionConfig,
  clampMcpAppHeight,
  createDefaultHostRpcInvoker,
  DEFAULT_MCP_APP_HEIGHT_PX,
  isSafeMcpAppEntryUrl,
  McpAppBridgeController,
  type McpAppRpcInvoker,
  type McpAppSecurityViolation,
  type McpAppToastPayload,
  normalizeMcpBasePath,
} from './mcp-app-bridge.ts'

export {
  clampMcpAppHeight,
  DEFAULT_MCP_APP_HEIGHT_PX,
  isAllowedMcpRpcTarget,
  isForbiddenHostCredentialTarget,
  isSafeMcpAppEntryUrl,
  MAX_MCP_APP_HEIGHT_PX,
  MCP_APP_INIT_EVENT_TYPE,
  MCP_APP_PROTOCOL_VERSION,
  MCP_APP_READY_EVENT_TYPE,
  type McpAppRpcInvoker,
  type McpAppSecurityViolation,
  type McpAppSecurityViolationReason,
  type McpAppToastPayload,
  type McpAppToastTone,
  MIN_MCP_APP_HEIGHT_PX,
} from './mcp-app-bridge.ts'

/**
 * Strictly locked iframe `sandbox` attribute for MCP Apps.
 *
 * Never permits `allow-same-origin`, `allow-top-navigation`, `allow-popups`,
 * `allow-forms`, or `allow-modals` so the sandbox executes in an opaque `"null"` origin.
 */
export const MCP_APP_IFRAME_SANDBOX = 'allow-scripts' as const

/** Default handshake readiness timeout in milliseconds (per 442 spec Section 6.4). */
export const DEFAULT_MCP_APP_HANDSHAKE_TIMEOUT_MS = 8_000

/** Default per-RPC timeout in milliseconds for bridged `rpc/call` requests. */
export const DEFAULT_MCP_APP_RPC_TIMEOUT_MS = 15_000

/** Lifecycle state of a mounted {@link McpAppSandbox} container. */
export type McpAppSandboxStatus = 'loading' | 'ready' | 'timeout' | 'blocked'

/** Props accepted by {@link McpAppSandbox}. */
export interface McpAppSandboxProps {
  /** Registered MCP App manifest descriptor specifying `entryUrl` and `allowedRpcs`. */
  readonly app: McpAppManifestEntry
  /** Active host color theme forwarded in the `init` handshake (`'light'` or `'dark'`). */
  readonly themeMode?: 'light' | 'dark'
  /** Optional read-only theme CSS token values forwarded in the `init` handshake. */
  readonly themeTokens?: Readonly<Record<string, string>>
  /** Optional Bot-Aware scope context summary forwarded in the `init` handshake. */
  readonly scope?: McpAppBridgeScope
  /** Optional short-lived single-app-scoped bridge token (never an admin cookie or bearer token). */
  readonly appSessionToken?: string
  /** Optional deployment sub-path prefix (e.g. `'/admin'`). */
  readonly basePath?: string
  /** Optional host-mediated RPC invoker; defaults to same-origin `POST /api/rpc/<target>`. */
  readonly onInvokeRpc?: McpAppRpcInvoker
  /** Optional callback receiving validated `ui/toast` requests from the sandbox. */
  readonly onToast?: (toast: McpAppToastPayload) => void
  /** Optional callback receiving validated `ui/open-route` relative route requests. */
  readonly onOpenRoute?: (routePath: string) => void
  /** Optional diagnostic callback invoked whenever an untrusted or malformed message is rejected. */
  readonly onSecurityViolation?: (violation: McpAppSecurityViolation) => void
  /** Optional handshake readiness timeout in milliseconds (defaults to 8000 ms). */
  readonly handshakeTimeoutMs?: number
  /** Optional per-RPC execution timeout in milliseconds (defaults to 15000 ms). */
  readonly rpcTimeoutMs?: number
  /** Optional initial iframe height in pixels, clamped to `[120, 2400]` (defaults to 420). */
  readonly initialHeightPx?: number
  /** Optional CSS class name applied to the outer container. */
  readonly className?: string
}

interface BridgeCallbackRefs {
  readonly onInvokeRpc?: McpAppRpcInvoker
  readonly onToast?: (toast: McpAppToastPayload) => void
  readonly onOpenRoute?: (routePath: string) => void
  readonly onSecurityViolation?: (violation: McpAppSecurityViolation) => void
}

function McpAppStatusAlert(props: {
  readonly title: string
  readonly status: 'blocked' | 'timeout'
  readonly entryUrl: string
  readonly className?: string
}): JSX.Element {
  const message =
    props.status === 'blocked'
      ? `已阻止加载不安全的扩展地址：${props.entryUrl}`
      : `扩展「${props.title}」在规定时间内未完成初始化，已停止加载。`
  return (
    <div
      role="alert"
      data-mcp-app-status={props.status}
      className={`border ${STUDIO_TONE_CLASSES.danger} rounded-[var(--studio-radius-md)] p-3 text-xs ${props.className ?? ''}`}
    >
      <div className="font-medium">{props.title}</div>
      <div className="mt-1 studio-mono">{message}</div>
    </div>
  )
}

function useMemoizedBridgeConfig(
  props: McpAppSandboxProps,
  callbacksRef: { readonly current: BridgeCallbackRefs },
  iframeRef: { readonly current: HTMLIFrameElement | null },
  setStatus: (status: McpAppSandboxStatus) => void,
  setHeightPx: (heightPx: number) => void,
): BridgeSessionConfig {
  const { app, themeMode, themeTokens, scope, appSessionToken, basePath } = props
  const handshakeMs = props.handshakeTimeoutMs ?? DEFAULT_MCP_APP_HANDSHAKE_TIMEOUT_MS
  const rpcMs = props.rpcTimeoutMs ?? DEFAULT_MCP_APP_RPC_TIMEOUT_MS
  return useMemo(() => {
    const defaultInvoker = createDefaultHostRpcInvoker(basePath)
    return {
      app,
      themeMode: themeMode ?? 'light',
      themeTokens: themeTokens ?? {},
      scope: scope ?? {},
      appSessionToken,
      rpcInvoker: (target, input, signal) =>
        (callbacksRef.current.onInvokeRpc ?? defaultInvoker)(target, input, signal),
      handshakeTimeoutMs: handshakeMs,
      rpcTimeoutMs: rpcMs,
      getIframeWindow: () => iframeRef.current?.contentWindow ?? null,
      onReady: () => setStatus('ready'),
      onTimeout: () => setStatus('timeout'),
      onResize: (nextHeight) => setHeightPx(nextHeight),
      onToast: (toast) => callbacksRef.current.onToast?.(toast),
      onOpenRoute: (routePath) => callbacksRef.current.onOpenRoute?.(routePath),
      onSecurityViolation: (violation) => callbacksRef.current.onSecurityViolation?.(violation),
    }
  }, [
    app,
    themeMode,
    themeTokens,
    scope,
    appSessionToken,
    basePath,
    handshakeMs,
    rpcMs,
    callbacksRef,
    iframeRef,
    setStatus,
    setHeightPx,
  ])
}

function useMcpAppSandboxBridge(
  props: McpAppSandboxProps,
  isEntrySafe: boolean,
  iframeRef: { readonly current: HTMLIFrameElement | null },
  setStatus: (status: McpAppSandboxStatus) => void,
  setHeightPx: (heightPx: number) => void,
): void {
  const callbacksRef = useRef<BridgeCallbackRefs>({})
  callbacksRef.current = {
    onInvokeRpc: props.onInvokeRpc,
    onToast: props.onToast,
    onOpenRoute: props.onOpenRoute,
    onSecurityViolation: props.onSecurityViolation,
  }
  const bridgeConfig = useMemoizedBridgeConfig(
    props,
    callbacksRef,
    iframeRef,
    setStatus,
    setHeightPx,
  )

  useEffect(() => {
    if (!isEntrySafe) {
      setStatus('blocked')
      callbacksRef.current.onSecurityViolation?.({
        reason: 'unsafe_entry_url',
        detail: `Blocked unsafe MCP App entry URL "${bridgeConfig.app.entryUrl}"`,
      })
      return
    }
    setStatus('loading')
    const controller = new McpAppBridgeController(bridgeConfig)
    return () => controller.dispose()
  }, [isEntrySafe, bridgeConfig, setStatus])
}

/**
 * Sandboxed MCP App iframe host component rendering strictly with
 * `sandbox="allow-scripts"` (never `allow-same-origin`, `allow-top-navigation`,
 * or `allow-popups`), `referrerPolicy="no-referrer"`, and a typed `postMessage`
 * JSON-RPC 2.0 capability bridge.
 *
 * @param props - MCP App manifest descriptor, theme/scope context, and RPC delegate.
 * @returns Isolated iframe container with handshake timeout and violation protection.
 */
export function McpAppSandbox(props: McpAppSandboxProps): JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const isEntrySafe = isSafeMcpAppEntryUrl(props.app.entryUrl, props.app.pluginId)
  const [status, setStatus] = useState<McpAppSandboxStatus>(isEntrySafe ? 'loading' : 'blocked')
  const [heightPx, setHeightPx] = useState<number>(() =>
    clampMcpAppHeight(props.initialHeightPx ?? DEFAULT_MCP_APP_HEIGHT_PX),
  )

  useMcpAppSandboxBridge(props, isEntrySafe, iframeRef, setStatus, setHeightPx)

  const resolvedSrc = useMemo(() => {
    if (!isEntrySafe) return ''
    return `${normalizeMcpBasePath(props.basePath)}${props.app.entryUrl}`
  }, [isEntrySafe, props.basePath, props.app.entryUrl])

  if (status === 'blocked' || status === 'timeout') {
    return (
      <McpAppStatusAlert
        title={props.app.title}
        status={status}
        entryUrl={props.app.entryUrl}
        className={props.className}
      />
    )
  }

  return (
    <div
      data-mcp-app-id={`${props.app.pluginId}:${props.app.appId}`}
      data-mcp-app-status={status}
      className={`border border-[var(--studio-hairline)] bg-[var(--studio-surface)] rounded-[var(--studio-radius-sm)] overflow-hidden ${props.className ?? ''}`}
    >
      <iframe
        ref={iframeRef}
        src={resolvedSrc}
        title={props.app.title}
        sandbox={MCP_APP_IFRAME_SANDBOX}
        referrerPolicy="no-referrer"
        style={{ width: '100%', height: `${String(heightPx)}px`, border: 0, display: 'block' }}
      />
    </div>
  )
}
