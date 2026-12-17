import type {
  ControlPlanePluginEntryView,
  ControlPlanePluginManifest,
  ControlPlaneProjectedConfigSchema,
} from '@elysia-ai/webui/contracts'
import React, { type ComponentType } from 'react'
import {
  SchemaForm,
  type SchemaFormNotifyFn,
  SecretVaultField,
} from '../components/schema-form/index.ts'
import {
  type ControlPlaneRpcClient,
  invokeClientRawRpc,
  resolveRuntimeBasePath,
} from './rpc-client.ts'

/** Current major version of the browser-side `window.__ELYSIA_STUDIO_SDK__` bridge. */
export const ELYSIA_STUDIO_SDK_VERSION = 1 as const

const PLUGIN_UI_PREFIX = '/api/plugin-ui/'
const ASCII_CONTROL_MAX = 0x1f
const ASCII_DEL = 0x7f
const FORBIDDEN_ASSET_SUBPATH_PATTERN = /(?:%(?:00|2e|5c|25|3a)|\\|\0|\/\/)/i

/** Props passed to author-owned custom plugin configuration pages (`inline-esm`). */
export interface PluginCustomConfigProps {
  readonly pluginId: string
  readonly manifest: ControlPlanePluginManifest
  readonly entry: ControlPlanePluginEntryView | null
  readonly value: Readonly<Record<string, unknown>>
  readonly onChange: (nextValue: Record<string, unknown>) => void
  readonly projectedSchema: ControlPlaneProjectedConfigSchema | null
  readonly SchemaForm: typeof SchemaForm
  readonly SecretVaultField: typeof SecretVaultField
  readonly rpcClient: ControlPlaneRpcClient
  readonly callRpc: (
    rpcKey: string,
    input?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<unknown>
  readonly readOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly notify: SchemaFormNotifyFn
}

/** Props passed to author-owned custom standalone navigation pages (`inline-esm`). */
export interface PluginCustomNavPageProps {
  readonly pluginId: string
  readonly pageId: string
  readonly rpcClient: ControlPlaneRpcClient
  readonly callRpc: (
    rpcKey: string,
    input?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<unknown>
  readonly readOnly: boolean
  readonly theme: 'light' | 'dark'
  readonly notify: SchemaFormNotifyFn
}

/** DOM mount signature accepted for framework-agnostic `inline-esm` plugin bundles (may return a cleanup callback). */
export type PluginCustomDomMountFn<TProps = PluginCustomConfigProps> = (
  container: HTMLElement,
  props: TProps,
) => unknown

/** Validated module contract loaded from `/api/plugin-ui/:pluginId/*`. */
export interface LoadedPluginUiModule<TProps = PluginCustomConfigProps> {
  /** Optional React component export (uses host React from `window.__ELYSIA_STUDIO_SDK__.React`). */
  readonly Component?: ComponentType<TProps>
  /** Optional framework-agnostic DOM mount function `(container, props) => cleanup`. */
  readonly mount?: PluginCustomDomMountFn<TProps>
  /** When `true` in `hybrid` mode, host omits auto-appending `<SchemaForm />` below custom UI. */
  readonly embedsSchemaForm: boolean
}

/** Global browser SDK exposed on `window.__ELYSIA_STUDIO_SDK__` for `inline-esm` plugin bundles. */
export interface ElysiaStudioBrowserSdk {
  readonly version: typeof ELYSIA_STUDIO_SDK_VERSION
  readonly React: typeof React
  readonly SchemaForm: typeof SchemaForm
  readonly SecretVaultField: typeof SecretVaultField
  readonly callRpc: (
    rpcKey: string,
    input?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<unknown>
  readonly notify: SchemaFormNotifyFn
}

/** Injectable ESM importer function allowing deterministic jsdom tests without network fetches. */
export type PluginUiModuleImporter = (resolvedUrl: string) => Promise<Record<string, unknown>>

function hasControlChars(text: string): boolean {
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx)
    if (code <= ASCII_CONTROL_MAX || code === ASCII_DEL) return true
  }
  return false
}

/**
 * Validate that a custom plugin UI asset URL is strictly confined to `/api/plugin-ui/<pluginId>/<subpath>`
 * without scheme injection, traversal segments, backslashes, or control characters.
 *
 * @param rawUrl - Candidate relative entry or stylesheet URL.
 * @returns `true` if safe to dynamically import or link.
 */
export function isSafePluginUiAssetUrl(rawUrl: string): boolean {
  if (rawUrl.length === 0 || hasControlChars(rawUrl)) return false
  const queryIdx = rawUrl.indexOf('?')
  const hashIdx = rawUrl.indexOf('#')
  let cutoff = rawUrl.length
  if (queryIdx >= 0 && queryIdx < cutoff) cutoff = queryIdx
  if (hashIdx >= 0 && hashIdx < cutoff) cutoff = hashIdx
  const pathname = rawUrl.slice(0, cutoff)
  if (!pathname.startsWith(PLUGIN_UI_PREFIX) || pathname.includes(':') || pathname.includes('\\')) {
    return false
  }
  const remainder = pathname.slice(PLUGIN_UI_PREFIX.length)
  const firstSlash = remainder.indexOf('/')
  if (firstSlash <= 0 || firstSlash === remainder.length - 1) return false
  const encodedPluginId = remainder.slice(0, firstSlash)
  const assetSubpath = remainder.slice(firstSlash + 1)
  if (encodedPluginId === '.' || encodedPluginId === '..') return false
  if (FORBIDDEN_ASSET_SUBPATH_PATTERN.test(assetSubpath)) return false
  const segments = assetSubpath.split('/')
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) return false
  return true
}

/**
 * Build an authenticated `/api/plugin-ui/<encodedPkg>/<cleanRel>` asset URL from a plugin's
 * package name and manifest relative path (for example `./dist/ui/style.css`).
 *
 * @param packageName - Canonical plugin package name.
 * @param relativeAssetPath - Relative asset path declared in `package.json#elysia.ui`.
 * @returns Safe relative URL or `undefined` if inputs are invalid.
 */
export function buildPluginUiAssetUrl(
  packageName: string,
  relativeAssetPath: string | undefined,
): string | undefined {
  if (!relativeAssetPath) return undefined
  const cleanRel = relativeAssetPath.replace(/^\.?\//, '')
  const candidate = `${PLUGIN_UI_PREFIX}${encodeURIComponent(packageName)}/${cleanRel}`
  return isSafePluginUiAssetUrl(candidate) ? candidate : undefined
}

/**
 * Install or refresh the shared host SDK on `window.__ELYSIA_STUDIO_SDK__` so `inline-esm`
 * plugin bundles reuse the exact host React 19 instance and `<SchemaForm />` primitives.
 *
 * @param rpcClient - Active control plane RPC client.
 * @param notify - Host toast/status notification callback.
 * @returns Installed {@link ElysiaStudioBrowserSdk} reference.
 */
export function installElysiaStudioSdk(
  rpcClient: ControlPlaneRpcClient,
  notify: SchemaFormNotifyFn,
): ElysiaStudioBrowserSdk {
  const sdk: ElysiaStudioBrowserSdk = Object.freeze({
    version: ELYSIA_STUDIO_SDK_VERSION,
    React,
    SchemaForm,
    SecretVaultField,
    callRpc: (
      rpcKey: string,
      input: Readonly<Record<string, unknown>> = {},
      signal?: AbortSignal,
    ) => invokeClientRawRpc(rpcClient, rpcKey, input, signal),
    notify,
  })
  ;(globalThis as { __ELYSIA_STUDIO_SDK__?: ElysiaStudioBrowserSdk }).__ELYSIA_STUDIO_SDK__ = sdk
  return sdk
}

/**
 * Attach a deduplicated plugin stylesheet `<link>` into `document.head` and return a cleanup callback.
 *
 * @param pluginId - Canonical plugin identifier.
 * @param stylesUrl - Safe `/api/plugin-ui/...` stylesheet URL.
 * @returns Disposer function removing the `<link>` tag if created.
 */
export function attachPluginStylesheet(
  pluginId: string,
  stylesUrl: string | undefined,
): () => void {
  if (typeof document === 'undefined' || !stylesUrl || !isSafePluginUiAssetUrl(stylesUrl)) {
    return () => undefined
  }
  const basePath = resolveRuntimeBasePath()
  const fullHref = `${basePath}${stylesUrl}`
  const existing = document.head.querySelector(
    `link[data-elysia-plugin-style="${CSS.escape(pluginId)}"]`,
  )
  if (existing !== null) {
    if (existing.getAttribute('href') === fullHref) return () => undefined
    existing.setAttribute('href', fullHref)
    return () => undefined
  }
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = fullHref
  link.dataset.elysiaPluginStyle = pluginId
  document.head.appendChild(link)
  return () => {
    link.remove()
  }
}

async function defaultDynamicImporter(resolvedUrl: string): Promise<Record<string, unknown>> {
  return (await import(/* @vite-ignore */ resolvedUrl)) as Record<string, unknown>
}

/**
 * Validate and dynamically load an author-owned `inline-esm` plugin UI bundle.
 *
 * Accepts either a default-exported React component (`export default function ...`) or
 * a framework-agnostic DOM mount function (`export function mount(el, props) { ... }`).
 *
 * @param entryUrl - Validated `/api/plugin-ui/...` relative ESM entry URL.
 * @param options - Optional custom base path and test importer override.
 * @returns Validated {@link LoadedPluginUiModule}.
 */
export async function loadPluginUiModule<TProps = PluginCustomConfigProps>(
  entryUrl: string,
  options?: {
    readonly basePath?: string
    readonly importer?: PluginUiModuleImporter
  },
): Promise<LoadedPluginUiModule<TProps>> {
  if (!isSafePluginUiAssetUrl(entryUrl)) {
    throw new Error(`已拦截不安全的自定义插件前端入口地址："${entryUrl}"`)
  }
  const basePath = options?.basePath ?? resolveRuntimeBasePath()
  const resolvedUrl = `${basePath}${entryUrl}`
  const importer = options?.importer ?? defaultDynamicImporter
  const rawModule = await importer(resolvedUrl)
  if (rawModule === null || typeof rawModule !== 'object') {
    throw new Error('插件前端模块导出为空或非对象')
  }

  const defaultExport = rawModule.default
  const mountExport = rawModule.mount
  const embedsSchemaForm = rawModule.embedsSchemaForm === true

  if (typeof defaultExport === 'function') {
    return {
      Component: defaultExport as ComponentType<TProps>,
      embedsSchemaForm,
    }
  }
  if (typeof mountExport === 'function') {
    return {
      mount: mountExport as PluginCustomDomMountFn<TProps>,
      embedsSchemaForm,
    }
  }
  throw new Error(
    '插件前端模块必须提供 `export default` React 组件或 `export function mount(el, props)`',
  )
}
