import type {
  ControlPlanePluginEntryView,
  ControlPlanePluginManifest,
  ControlPlaneProjectedConfigSchema,
  McpAppManifestEntry,
  WebuiNavPageRegistration,
} from '@elysia-ai/webui/contracts'
import { AlertTriangle, Code2, Loader2, RefreshCw, SlidersHorizontal } from 'lucide-react'
import {
  Component,
  type ErrorInfo,
  type JSX,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  attachPluginStylesheet,
  buildPluginUiAssetUrl,
  installElysiaStudioSdk,
  type LoadedPluginUiModule,
  loadPluginUiModule,
  type PluginCustomConfigProps,
  type PluginCustomDomMountFn,
  type PluginCustomNavPageProps,
  type PluginUiModuleImporter,
} from '../lib/plugin-ui-loader.ts'
import { isPluginIdMatchingPackage } from '../lib/router.ts'
import { type ControlPlaneRpcClient, invokeClientRawRpc } from '../lib/rpc-client.ts'
import { isSafeMcpAppEntryUrl, McpAppSandbox } from './McpAppSandbox.tsx'
import { SandboxAppSessionPane } from './SandboxAppSessionPane.tsx'
import { SchemaForm, type SchemaFormNotifyFn, SecretVaultField } from './schema-form/index.ts'

const SANDBOX_IFRAME_MCP = 'iframe-mcp'
const UI_MODE_HYBRID = 'hybrid'
const DEFAULT_THEME = 'light' as const
const CONFIG_APP_ID_SUFFIX = '-config'

/** Props accepted by {@link PluginUiHost}. */
export interface PluginUiHostProps {
  /** Canonical plugin package name (e.g. `@elysia-ai/plugin-llm-openai`). */
  readonly pluginId: string
  /** Parsed plugin manifest carrying `ui.mode`, `ui.sandbox`, `ui.entry`, and `ui.styles`. */
  readonly manifest: ControlPlanePluginManifest
  /** Resolved custom entry URL returned by `plugins/getDetail` (`customConfigEntryUrl`). */
  readonly customEntryUrl?: string
  /** Active configured entry being edited, if any. */
  readonly entry: ControlPlanePluginEntryView | null
  /** Live configuration draft object. */
  readonly value: Readonly<Record<string, unknown>>
  /** Callback updating the live configuration draft object. */
  readonly onChange: (nextValue: Record<string, unknown>) => void
  /** Projected JSON Schema used in `hybrid` mode and for fallback to `<SchemaForm />`. */
  readonly projectedSchema: ControlPlaneProjectedConfigSchema | null
  /** Control plane RPC client forwarded into the custom frontend and `<SchemaForm />`. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Whether editing is read-only (for example `observer` role). */
  readonly readOnly?: boolean
  /** Active Studio color theme (`'light'` or `'dark'`). */
  readonly theme?: 'light' | 'dark'
  /** Optional notification callback. */
  readonly onNotify?: SchemaFormNotifyFn
  /** Optional callback switching the host page back to declarative `<SchemaForm />`. */
  readonly onFallbackToSchema?: () => void
  /** Optional callback switching the host page back to raw JSONC editor mode. */
  readonly onFallbackToJsonc?: () => void
  /** Optional injectable ESM importer for deterministic testing. */
  readonly moduleImporter?: PluginUiModuleImporter
  /** Optional matching MCP App descriptor when `sandbox === 'iframe-mcp'`. */
  readonly registeredMcpApp?: McpAppManifestEntry
  /** Optional full manifest MCP App list used to auto-match `iframe-mcp` entries. */
  readonly mcpApps?: readonly McpAppManifestEntry[]
}

interface PluginUiErrorBoundaryProps {
  readonly resetKey: string
  readonly pluginId: string
  readonly hasSchemaFallback: boolean
  readonly onFallbackToSchema?: () => void
  readonly onFallbackToJsonc?: () => void
  readonly onRetry: () => void
  readonly children: ReactNode
}

interface PluginUiErrorBoundaryState {
  readonly hasError: boolean
  readonly errorMessage: string
}

class PluginUiErrorBoundary extends Component<
  PluginUiErrorBoundaryProps,
  PluginUiErrorBoundaryState
> {
  override state: PluginUiErrorBoundaryState = { hasError: false, errorMessage: '' }

  static getDerivedStateFromError(error: unknown): PluginUiErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : String(error),
    }
  }

  override componentDidCatch(_error: Error, _errorInfo: ErrorInfo): void {
    // Error state is rendered inline with safe fallback controls; host Studio remains intact.
  }

  override componentDidUpdate(prevProps: PluginUiErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, errorMessage: '' })
    }
  }

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children
    return (
      <PluginUiDegradedPanel
        pluginId={this.props.pluginId}
        reason={this.state.errorMessage}
        hasSchemaFallback={this.props.hasSchemaFallback}
        onFallbackToSchema={this.props.onFallbackToSchema}
        onFallbackToJsonc={this.props.onFallbackToJsonc}
        onRetry={() => {
          this.setState({ hasError: false, errorMessage: '' })
          this.props.onRetry()
        }}
      />
    )
  }
}

function PluginUiDegradedPanel(props: {
  readonly pluginId: string
  readonly reason: string
  readonly hasSchemaFallback: boolean
  readonly onFallbackToSchema?: () => void
  readonly onFallbackToJsonc?: () => void
  readonly onRetry: () => void
}): JSX.Element {
  return (
    <div
      role="alert"
      data-plugin-ui-degraded={props.pluginId}
      className="p-4 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] space-y-3"
    >
      <div className="flex items-start gap-2.5 text-[var(--studio-danger)]">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-semibold">
            插件自定义前端加载或渲染异常 · {props.pluginId}
          </div>
          <p className="text-xs studio-mono break-all opacity-90">{props.reason}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {props.hasSchemaFallback && props.onFallbackToSchema ? (
          <button
            type="button"
            onClick={props.onFallbackToSchema}
            className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>切回 Schema 表单</span>
          </button>
        ) : null}
        {props.onFallbackToJsonc ? (
          <button
            type="button"
            onClick={props.onFallbackToJsonc}
            className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <Code2 className="w-3.5 h-3.5" />
            <span>切回 JSONC 源码</span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={props.onRetry}
          className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-medium rounded border border-[var(--studio-danger-border)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>重试加载</span>
        </button>
      </div>
    </div>
  )
}

function DomMountedCustomPlugin<TProps>(props: {
  readonly mountFn: PluginCustomDomMountFn<TProps>
  readonly pluginProps: TProps
  readonly onMountError: (error: Error) => void
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const latestPropsRef = useRef(props.pluginProps)
  latestPropsRef.current = props.pluginProps

  useEffect(() => {
    const node = containerRef.current
    if (node === null) return
    let cleanup: (() => void) | undefined
    try {
      const maybeCleanup = props.mountFn(node, latestPropsRef.current)
      if (typeof maybeCleanup === 'function') cleanup = maybeCleanup as () => void
    } catch (error: unknown) {
      props.onMountError(error instanceof Error ? error : new Error(String(error)))
    }
    return () => {
      try {
        cleanup?.()
      } catch {
        // Ignore third-party cleanup throw on unmount.
      }
      node.replaceChildren()
    }
  }, [props.mountFn, props.onMountError])

  return <div ref={containerRef} data-plugin-ui-dom-root />
}

function buildReloadableEntryUrl(entryUrl: string, reloadNonce: number): string {
  if (reloadNonce <= 0) return entryUrl
  const separator = entryUrl.includes('?') ? '&' : '?'
  return `${entryUrl}${separator}reload=${String(reloadNonce)}`
}

function useCustomPluginUiModule<TProps>(params: {
  readonly isIframeSandbox: boolean
  readonly entryUrl: string | undefined
  readonly missingEntryMessage: string
  readonly rpcClient: ControlPlaneRpcClient
  readonly notify: SchemaFormNotifyFn
  readonly moduleImporter?: PluginUiModuleImporter
}) {
  const [reloadNonce, setReloadNonce] = useState(0)
  const [loadedModule, setLoadedModule] = useState<LoadedPluginUiModule<TProps> | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)

  useEffect(() => {
    if (params.isIframeSandbox) return
    installElysiaStudioSdk(params.rpcClient, params.notify)
  }, [params.isIframeSandbox, params.notify, params.rpcClient])

  useEffect(() => {
    if (params.isIframeSandbox) return
    if (!params.entryUrl) {
      setLoadedModule(null)
      setLoadError(params.missingEntryMessage)
      return
    }

    let isCancelled = false
    setIsLoading(true)
    setLoadError(null)
    setLoadedModule(null)
    const effectiveEntryUrl = buildReloadableEntryUrl(params.entryUrl, reloadNonce)

    void loadPluginUiModule<TProps>(effectiveEntryUrl, {
      importer: params.moduleImporter,
    })
      .then((loadedUiModule) => {
        if (!isCancelled) setLoadedModule(loadedUiModule)
      })
      .catch((error: unknown) => {
        if (!isCancelled) {
          setLoadError(error instanceof Error ? error.message : String(error))
        }
      })
      .finally(() => {
        if (!isCancelled) setIsLoading(false)
      })

    return () => {
      isCancelled = true
    }
  }, [
    params.entryUrl,
    params.isIframeSandbox,
    params.missingEntryMessage,
    params.moduleImporter,
    reloadNonce,
  ])

  const handleRetry = (): void => {
    setLoadError(null)
    setReloadNonce((prevNonce) => prevNonce + 1)
  }

  return { reloadNonce, loadedModule, loadError, isLoading, setLoadError, handleRetry }
}

function CustomPluginModuleView<TProps extends object>(props: {
  readonly resetKey: string
  readonly pluginId: string
  readonly loadedModule: LoadedPluginUiModule<TProps>
  readonly pluginProps: TProps
  readonly hasSchemaFallback: boolean
  readonly onFallbackToSchema?: () => void
  readonly onFallbackToJsonc?: () => void
  readonly onRetry: () => void
  readonly onMountError: (message: string) => void
}): JSX.Element {
  const CustomComponent = props.loadedModule.Component
  return (
    <PluginUiErrorBoundary
      resetKey={props.resetKey}
      pluginId={props.pluginId}
      hasSchemaFallback={props.hasSchemaFallback}
      onFallbackToSchema={props.onFallbackToSchema}
      onFallbackToJsonc={props.onFallbackToJsonc}
      onRetry={props.onRetry}
    >
      {CustomComponent !== undefined ? (
        <CustomComponent {...props.pluginProps} />
      ) : props.loadedModule.mount !== undefined ? (
        <DomMountedCustomPlugin
          mountFn={props.loadedModule.mount}
          pluginProps={props.pluginProps}
          onMountError={(mountError) => props.onMountError(mountError.message)}
        />
      ) : null}
    </PluginUiErrorBoundary>
  )
}

function IframeMcpStage(props: {
  readonly registeredApp: McpAppManifestEntry | null
  readonly fallbackApp: McpAppManifestEntry | null
  readonly rpcClient: ControlPlaneRpcClient
  readonly theme: 'light' | 'dark'
  readonly notify: SchemaFormNotifyFn
  readonly pluginId: string
  readonly degradedReason: string
  readonly hasSchemaFallback: boolean
  readonly onFallbackToSchema?: () => void
  readonly onFallbackToJsonc?: () => void
  readonly onRetry: () => void
}): JSX.Element {
  if (props.registeredApp !== null) {
    return (
      <SandboxAppSessionPane
        app={props.registeredApp}
        rpcClient={props.rpcClient}
        themeMode={props.theme}
        shouldShowMetaStrip={false}
        onToast={(toast) => props.notify(toast.message, toast.tone)}
      />
    )
  }
  if (props.fallbackApp !== null) {
    return (
      <McpAppSandbox
        app={props.fallbackApp}
        themeMode={props.theme}
        onToast={(toast) => props.notify(toast.message, toast.tone)}
      />
    )
  }
  return (
    <PluginUiDegradedPanel
      pluginId={props.pluginId}
      reason={props.degradedReason}
      hasSchemaFallback={props.hasSchemaFallback}
      onFallbackToSchema={props.onFallbackToSchema}
      onFallbackToJsonc={props.onFallbackToJsonc}
      onRetry={props.onRetry}
    />
  )
}

/**
 * Dual-track plugin UI renderer hosting author-owned custom frontends (`inline-esm` or
 * `iframe-mcp`) in `custom` or `hybrid` mode, wrapped in an isolated `PluginUiErrorBoundary`
 * with instant fallback to `<SchemaForm />` or JSONC source.
 *
 * @param props - Plugin manifest, entry config draft, projected schema, and fallback handlers.
 * @returns Sandboxed or inline-ESM custom plugin UI with optional hybrid SchemaForm.
 */
export function PluginUiHost(props: PluginUiHostProps): JSX.Element {
  const notify: SchemaFormNotifyFn = useMemo(
    () => props.onNotify ?? (() => undefined),
    [props.onNotify],
  )
  const theme = props.theme ?? DEFAULT_THEME
  const isReadOnly = Boolean(props.readOnly)
  const isIframeSandbox = props.manifest.ui.sandbox === SANDBOX_IFRAME_MCP

  useEffect(() => {
    if (isIframeSandbox) return
    const stylesUrl = buildPluginUiAssetUrl(props.pluginId, props.manifest.ui.styles)
    return attachPluginStylesheet(props.pluginId, stylesUrl)
  }, [isIframeSandbox, props.manifest.ui.styles, props.pluginId])

  const moduleState = useCustomPluginUiModule<PluginCustomConfigProps>({
    isIframeSandbox,
    entryUrl: props.customEntryUrl,
    missingEntryMessage: '插件声明了自定义前端，但未提供有效的 entry 入口文件',
    rpcClient: props.rpcClient,
    notify,
    moduleImporter: props.moduleImporter,
  })

  if (isIframeSandbox) {
    const matchedRegisteredApp: McpAppManifestEntry | null =
      props.registeredMcpApp ??
      props.mcpApps?.find(
        (app) =>
          isPluginIdMatchingPackage(app.pluginId, props.pluginId) ||
          (props.customEntryUrl !== undefined && app.entryUrl === props.customEntryUrl),
      ) ??
      null
    const fallbackMcpApp: McpAppManifestEntry | null =
      props.customEntryUrl && isSafeMcpAppEntryUrl(props.customEntryUrl, props.pluginId)
        ? {
            pluginId: props.pluginId,
            appId: `${props.pluginId}${CONFIG_APP_ID_SUFFIX}`,
            title: props.manifest.displayName,
            entryUrl: props.customEntryUrl,
            allowedRpcs: [],
            assetHash: props.manifest.version,
          }
        : null

    if (matchedRegisteredApp === null && fallbackMcpApp === null) {
      return (
        <PluginUiDegradedPanel
          pluginId={props.pluginId}
          reason={`iframe-mcp 沙箱入口 "${props.customEntryUrl ?? '(空)'}" 未注册为受信任 MCP App`}
          hasSchemaFallback={props.projectedSchema !== null}
          onFallbackToSchema={props.onFallbackToSchema}
          onFallbackToJsonc={props.onFallbackToJsonc}
          onRetry={moduleState.handleRetry}
        />
      )
    }

    return (
      <div className="space-y-4" data-plugin-ui-mode={props.manifest.ui.mode}>
        <IframeMcpStage
          registeredApp={matchedRegisteredApp}
          fallbackApp={fallbackMcpApp}
          rpcClient={props.rpcClient}
          theme={theme}
          notify={notify}
          pluginId={props.pluginId}
          degradedReason={`iframe-mcp 沙箱入口 "${props.customEntryUrl ?? '(空)'}" 未注册为受信任 MCP App`}
          hasSchemaFallback={props.projectedSchema !== null}
          onFallbackToSchema={props.onFallbackToSchema}
          onFallbackToJsonc={props.onFallbackToJsonc}
          onRetry={moduleState.handleRetry}
        />
        {props.manifest.ui.mode === UI_MODE_HYBRID && props.projectedSchema !== null ? (
          <SchemaForm
            projectedSchema={props.projectedSchema}
            value={props.value}
            onChange={props.onChange}
            rpcClient={props.rpcClient}
            entryId={props.entry?.id}
            readOnly={isReadOnly}
            onNotify={notify}
          />
        ) : null}
      </div>
    )
  }

  if (moduleState.loadError !== null) {
    return (
      <PluginUiDegradedPanel
        pluginId={props.pluginId}
        reason={moduleState.loadError}
        hasSchemaFallback={props.projectedSchema !== null}
        onFallbackToSchema={props.onFallbackToSchema}
        onFallbackToJsonc={props.onFallbackToJsonc}
        onRetry={moduleState.handleRetry}
      />
    )
  }

  if (moduleState.isLoading || moduleState.loadedModule === null) {
    return (
      <div
        data-plugin-ui-loading
        className="flex items-center gap-2 px-4 py-8 text-xs text-[var(--studio-ink-muted)] rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface)]"
      >
        <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
        <span>正在加载「{props.manifest.displayName}」自定义配置界面...</span>
      </div>
    )
  }

  const pluginProps: PluginCustomConfigProps = {
    pluginId: props.pluginId,
    manifest: props.manifest,
    entry: props.entry,
    value: props.value,
    onChange: props.onChange,
    projectedSchema: props.projectedSchema,
    SchemaForm,
    SecretVaultField,
    rpcClient: props.rpcClient,
    callRpc: (rpcKey, input = {}, signal) =>
      invokeClientRawRpc(props.rpcClient, rpcKey, input, signal),
    readOnly: isReadOnly,
    theme,
    notify,
  }

  const shouldAppendSchemaForm =
    props.manifest.ui.mode === UI_MODE_HYBRID && !moduleState.loadedModule.embedsSchemaForm

  return (
    <div className="space-y-4" data-plugin-ui-mode={props.manifest.ui.mode}>
      <CustomPluginModuleView
        resetKey={`${props.pluginId}:${props.customEntryUrl ?? ''}:${String(moduleState.reloadNonce)}`}
        pluginId={props.pluginId}
        loadedModule={moduleState.loadedModule}
        pluginProps={pluginProps}
        hasSchemaFallback={props.projectedSchema !== null}
        onFallbackToSchema={props.onFallbackToSchema}
        onFallbackToJsonc={props.onFallbackToJsonc}
        onRetry={moduleState.handleRetry}
        onMountError={moduleState.setLoadError}
      />

      {shouldAppendSchemaForm && props.projectedSchema !== null ? (
        <SchemaForm
          projectedSchema={props.projectedSchema}
          value={props.value}
          onChange={props.onChange}
          rpcClient={props.rpcClient}
          entryId={props.entry?.id}
          readOnly={isReadOnly}
          onNotify={notify}
        />
      ) : null}
    </div>
  )
}

/** Props accepted by {@link PluginCustomNavPageHost}. */
export interface PluginCustomNavPageHostProps {
  readonly navPage: WebuiNavPageRegistration
  readonly rpcClient: ControlPlaneRpcClient
  readonly readOnly?: boolean
  readonly theme?: 'light' | 'dark'
  readonly onNotify?: SchemaFormNotifyFn
  readonly moduleImporter?: PluginUiModuleImporter
  readonly registeredMcpApp?: McpAppManifestEntry
}

/**
 * Isolated host mounting a plugin-contributed dynamic sidebar navigation page (`navPage.entryUrl`)
 * via either `inline-esm` or `iframe-mcp` with ErrorBoundary fault isolation.
 *
 * @param props - Registered navigation page metadata, RPC client, theme, and optional MCP App.
 * @returns Sandboxed or inline-ESM custom navigation page host.
 */
export function PluginCustomNavPageHost(props: PluginCustomNavPageHostProps): JSX.Element {
  const notify: SchemaFormNotifyFn = useMemo(
    () => props.onNotify ?? (() => undefined),
    [props.onNotify],
  )
  const theme = props.theme ?? DEFAULT_THEME
  const isReadOnly = Boolean(props.readOnly)
  const isIframeSandbox = props.navPage.sandbox === SANDBOX_IFRAME_MCP

  const moduleState = useCustomPluginUiModule<PluginCustomNavPageProps>({
    isIframeSandbox,
    entryUrl: props.navPage.entryUrl,
    missingEntryMessage: '插件自定义导航页缺少 entryUrl',
    rpcClient: props.rpcClient,
    notify,
    moduleImporter: props.moduleImporter,
  })

  if (isIframeSandbox) {
    const fallbackMcpApp: McpAppManifestEntry | null =
      props.navPage.entryUrl && isSafeMcpAppEntryUrl(props.navPage.entryUrl, props.navPage.pluginId)
        ? {
            pluginId: props.navPage.pluginId,
            appId: props.navPage.id,
            title: props.navPage.title,
            entryUrl: props.navPage.entryUrl,
            allowedRpcs: [],
            assetHash: props.navPage.id,
          }
        : null
    return (
      <IframeMcpStage
        registeredApp={props.registeredMcpApp ?? null}
        fallbackApp={fallbackMcpApp}
        rpcClient={props.rpcClient}
        theme={theme}
        notify={notify}
        pluginId={props.navPage.pluginId}
        degradedReason={`导航页「${props.navPage.title}」的 iframe-mcp 入口无效或未注册`}
        hasSchemaFallback={false}
        onRetry={moduleState.handleRetry}
      />
    )
  }

  if (moduleState.loadError !== null) {
    return (
      <PluginUiDegradedPanel
        pluginId={props.navPage.pluginId}
        reason={moduleState.loadError}
        hasSchemaFallback={false}
        onRetry={moduleState.handleRetry}
      />
    )
  }

  if (moduleState.isLoading || moduleState.loadedModule === null) {
    return (
      <div className="flex items-center gap-2 px-4 py-8 text-xs text-[var(--studio-ink-muted)]">
        <Loader2 className="w-4 h-4 animate-spin text-[var(--studio-accent)]" />
        <span>正在加载「{props.navPage.title}」...</span>
      </div>
    )
  }

  const pageProps: PluginCustomNavPageProps = {
    pluginId: props.navPage.pluginId,
    pageId: props.navPage.id,
    rpcClient: props.rpcClient,
    callRpc: (rpcKey, input = {}, signal) =>
      invokeClientRawRpc(props.rpcClient, rpcKey, input, signal),
    readOnly: isReadOnly,
    theme,
    notify,
  }

  return (
    <CustomPluginModuleView
      resetKey={`${props.navPage.id}:${props.navPage.entryUrl ?? ''}:${String(moduleState.reloadNonce)}`}
      pluginId={props.navPage.pluginId}
      loadedModule={moduleState.loadedModule}
      pluginProps={pageProps}
      hasSchemaFallback={false}
      onRetry={moduleState.handleRetry}
      onMountError={moduleState.setLoadError}
    />
  )
}
