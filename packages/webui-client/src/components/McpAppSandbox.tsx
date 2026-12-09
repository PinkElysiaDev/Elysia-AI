import type {
  McpAppBridgeMethod,
  McpAppBridgeScope,
  McpAppInitHandshake,
  McpAppJsonRpcResponse,
  McpAppManifestEntry,
  RpcResponse,
} from '@elysia-ai/webui/contracts'
import { type JSX, useEffect, useMemo, useRef, useState } from 'react'

/**
 * Strictly locked iframe `sandbox` attribute for MCP Apps.
 *
 * Never permits `allow-same-origin`, `allow-top-navigation`, `allow-popups`,
 * `allow-forms`, or `allow-modals` so the sandbox executes in an opaque `"null"` origin.
 */
export const MCP_APP_IFRAME_SANDBOX = 'allow-scripts' as const

/** Protocol version advertised in host-to-iframe initialization handshakes. */
export const MCP_APP_PROTOCOL_VERSION = '1.0' as const

/** Ready handshake message type sent by a sandboxed MCP App after load. */
export const MCP_APP_READY_EVENT_TYPE = 'elysia:mcp-app:ready' as const

/** Init handshake message type sent by the host to establish the bridge. */
export const MCP_APP_INIT_EVENT_TYPE = 'elysia:mcp-app:init' as const

/** Minimum allowed sandbox iframe height in CSS pixels. */
export const MIN_MCP_APP_HEIGHT_PX = 120

/** Maximum allowed sandbox iframe height in CSS pixels. */
export const MAX_MCP_APP_HEIGHT_PX = 2_400

/** Default initial sandbox iframe height in CSS pixels. */
export const DEFAULT_MCP_APP_HEIGHT_PX = 420

/** Default handshake readiness timeout in milliseconds (per 442 spec Section 6.4). */
export const DEFAULT_MCP_APP_HANDSHAKE_TIMEOUT_MS = 8_000

/** Default per-RPC timeout in milliseconds for bridged `rpc/call` requests. */
export const DEFAULT_MCP_APP_RPC_TIMEOUT_MS = 15_000

const JSONRPC_VERSION = '2.0' as const
const JSONRPC_ERROR_INVALID_REQUEST = -32600
const JSONRPC_ERROR_METHOD_NOT_FOUND = -32601
const JSONRPC_ERROR_INVALID_PARAMS = -32602
const JSONRPC_ERROR_INTERNAL = -32603
const JSONRPC_ERROR_FORBIDDEN = -32003
const JSONRPC_ERROR_TIMEOUT = -32008
const JSONRPC_ERROR_TOO_MANY_REQUESTS = -32029

const MAX_RPC_ID_LENGTH = 128
const MAX_TOAST_MESSAGE_LENGTH = 300
const MAX_INFLIGHT_RPC_CALLS = 16
const MAX_PAYLOAD_INSPECT_DEPTH = 12
const ASCII_CONTROL_MAX_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const TARGET_ORIGIN_WILDCARD = '*'
const RPC_ENDPOINT_PREFIX = '/api/rpc/'
const JSON_CONTENT_TYPE = 'application/json'

const VALID_PLUGIN_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const VALID_RPC_TARGET_PATTERN = /^[a-zA-Z0-9_-]{1,64}\/[a-zA-Z0-9_-]{1,64}$/
const FORBIDDEN_URL_TOKENS_PATTERN = /(?:%(?:00|2e|2f|5c|25|3a)|\\|\0|\/\/)/i
const FORBIDDEN_CREDENTIAL_PROBE_PATTERN =
  /(?:cookie|elysia_session|admintoken|sessiontoken|hosttoken|localstorage|sessionstorage|credential|password|secret)/i

const FORBIDDEN_RPC_PREFIXES: readonly string[] = ['auth/', 'secrets/', 'host/']
const FORBIDDEN_RPC_EXACT: ReadonlySet<string> = new Set([
  'mcpapps/issuesessiontoken',
  'mcpapps/verifysessiontoken',
])
const FORBIDDEN_PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])
const ALLOWED_BRIDGE_METHODS: ReadonlySet<McpAppBridgeMethod> = new Set([
  'rpc/call',
  'ui/resize',
  'ui/toast',
  'ui/open-route',
])
const ALLOWED_TOAST_TONES: ReadonlySet<McpAppToastTone> = new Set([
  'info',
  'success',
  'warn',
  'error',
])

/** Lifecycle state of a mounted {@link McpAppSandbox} container. */
export type McpAppSandboxStatus = 'loading' | 'ready' | 'timeout' | 'blocked'

/** Severity tones permitted by sandbox `ui/toast` notifications. */
export type McpAppToastTone = 'info' | 'success' | 'warn' | 'error'

/** Payload delivered to `onToast` when a sandbox sends a valid `ui/toast` request. */
export interface McpAppToastPayload {
  readonly message: string
  readonly tone: McpAppToastTone
}

/** Security violation reasons reported by `McpAppSandbox` when rejecting untrusted traffic. */
export type McpAppSecurityViolationReason =
  | 'unsafe_entry_url'
  | 'untrusted_source'
  | 'untrusted_origin'
  | 'app_id_mismatch'
  | 'handshake_required'
  | 'malformed_payload'
  | 'unauthorized_method'
  | 'unauthorized_rpc_target'
  | 'forbidden_credential_access'
  | 'unsafe_route'

/** Structured diagnostic payload emitted to `onSecurityViolation`. */
export interface McpAppSecurityViolation {
  readonly reason: McpAppSecurityViolationReason
  readonly detail: string
}

/** Host-mediated RPC invocation delegate executed only after whitelist validation passes. */
export type McpAppRpcInvoker = (
  target: string,
  input: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) => Promise<unknown>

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

interface PendingRpcCallEntry {
  readonly controller: AbortController
  readonly timerId: ReturnType<typeof setTimeout>
}

interface ParsedBridgeRequest {
  readonly id: string | number
  readonly method: McpAppBridgeMethod
  readonly params: Readonly<Record<string, unknown>>
}

interface RejectedBridgeRequest {
  readonly isOk: false
  readonly id: string | number | null
  readonly code: number
  readonly message: string
  readonly violation: McpAppSecurityViolation
}

type BridgeRequestParseResult =
  | { readonly isOk: true; readonly request: ParsedBridgeRequest }
  | RejectedBridgeRequest

type ReplySender = (response: McpAppJsonRpcResponse) => void

interface BridgeSessionConfig {
  readonly app: McpAppManifestEntry
  readonly themeMode: 'light' | 'dark'
  readonly themeTokens: Readonly<Record<string, string>>
  readonly scope: McpAppBridgeScope
  readonly appSessionToken?: string
  readonly rpcInvoker: McpAppRpcInvoker
  readonly handshakeTimeoutMs: number
  readonly rpcTimeoutMs: number
  readonly getIframeWindow: () => Window | null
  readonly onReady: () => void
  readonly onTimeout: () => void
  readonly onResize: (heightPx: number) => void
  readonly onToast?: (toast: McpAppToastPayload) => void
  readonly onOpenRoute?: (routePath: string) => void
  readonly onSecurityViolation?: (violation: McpAppSecurityViolation) => void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasControlChars(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= ASCII_CONTROL_MAX_CODE || code === ASCII_DEL_CODE) return true
  }
  return false
}

function hasUnsafePrototypeKey(value: unknown, depth: number): boolean {
  if (value === null || typeof value !== 'object') return false
  if (depth > MAX_PAYLOAD_INSPECT_DEPTH) return true
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsafePrototypeKey(item, depth + 1))
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) return true
    if (hasUnsafePrototypeKey((value as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

function stripUrlQueryAndHash(rawUrl: string): string {
  const queryIdx = rawUrl.indexOf('?')
  const hashIdx = rawUrl.indexOf('#')
  let cutoff = rawUrl.length
  if (queryIdx >= 0 && queryIdx < cutoff) cutoff = queryIdx
  if (hashIdx >= 0 && hashIdx < cutoff) cutoff = hashIdx
  return rawUrl.slice(0, cutoff)
}

function hasUnsafePathSegmentsOrEncoding(rawPathOnly: string): boolean {
  if (
    rawPathOnly.includes(':') ||
    hasControlChars(rawPathOnly) ||
    FORBIDDEN_URL_TOKENS_PATTERN.test(rawPathOnly) ||
    rawPathOnly.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    return true
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathOnly)
  } catch {
    return true
  }
  return (
    decoded.includes(':') ||
    hasControlChars(decoded) ||
    FORBIDDEN_URL_TOKENS_PATTERN.test(decoded) ||
    decoded.split('/').some((segment) => segment === '.' || segment === '..')
  )
}

function normalizeBasePath(basePath: string | undefined): string {
  if (!basePath || basePath === '/') return ''
  return basePath.endsWith('/') ? basePath.slice(0, -1) : basePath
}

/**
 * Clamp an iframe height request strictly within `[120, 2400]` CSS pixels.
 *
 * @param rawHeight - Requested numeric height.
 * @returns Rounded pixel height constrained to the safe layout interval.
 */
export function clampMcpAppHeight(rawHeight: number): number {
  if (!Number.isFinite(rawHeight)) return DEFAULT_MCP_APP_HEIGHT_PX
  return Math.round(Math.min(MAX_MCP_APP_HEIGHT_PX, Math.max(MIN_MCP_APP_HEIGHT_PX, rawHeight)))
}

/**
 * Validate that an MCP App entry URL is confined to `/apps/<pluginId>/...` without
 * scheme injection, double slashes, control characters, or traversal segments.
 *
 * @param entryUrl - Candidate iframe `src` path from the manifest.
 * @param pluginId - Owning plugin identifier expected in the URL prefix.
 * @returns `true` if the URL is safe to mount inside the sandboxed iframe.
 */
export function isSafeMcpAppEntryUrl(entryUrl: string, pluginId: string): boolean {
  if (!VALID_PLUGIN_ID_PATTERN.test(pluginId) || pluginId === '.' || pluginId === '..') {
    return false
  }
  if (hasControlChars(entryUrl)) return false
  const pathnameOnly = stripUrlQueryAndHash(entryUrl)
  const expectedPrefix = `/apps/${pluginId}/`
  if (!pathnameOnly.startsWith(expectedPrefix) || pathnameOnly.length <= expectedPrefix.length) {
    return false
  }
  return !hasUnsafePathSegmentsOrEncoding(pathnameOnly)
}

/**
 * Determine whether an RPC target or bridge method attempts to probe host credentials,
 * auth cookies, secrets, or session token endpoints.
 *
 * @param targetOrMethod - Candidate RPC target or JSON-RPC method name.
 * @returns `true` if the call targets forbidden host credential surfaces.
 */
export function isForbiddenHostCredentialTarget(targetOrMethod: string): boolean {
  const normalized = targetOrMethod.trim().toLowerCase()
  if (FORBIDDEN_RPC_EXACT.has(normalized)) return true
  if (FORBIDDEN_RPC_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true
  return FORBIDDEN_CREDENTIAL_PROBE_PATTERN.test(normalized)
}

/**
 * Verify that an `rpc/call` target is well-formed, not a forbidden credential surface,
 * and explicitly declared in the MCP App's `allowedRpcs` whitelist.
 *
 * @param target - Candidate `<namespace>/<method>` RPC target.
 * @param allowedRpcs - Manifest-declared RPC allowlist for the mounted MCP App.
 * @returns `true` if the host bridge may proxy this RPC target.
 */
export function isAllowedMcpRpcTarget(target: string, allowedRpcs: readonly string[]): boolean {
  if (!VALID_RPC_TARGET_PATTERN.test(target)) return false
  if (isForbiddenHostCredentialTarget(target)) return false
  return allowedRpcs.includes(target)
}

function isSafeRelativeRoutePath(routePath: string): boolean {
  if (!routePath.startsWith('/') || routePath.startsWith('//') || hasControlChars(routePath)) {
    return false
  }
  const pathnameOnly = stripUrlQueryAndHash(routePath)
  return !hasUnsafePathSegmentsOrEncoding(pathnameOnly)
}

function isValidRpcId(value: unknown): value is string | number {
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_RPC_ID_LENGTH
}

function isPotentialBridgePayload(value: unknown): boolean {
  if (!isPlainRecord(value)) return false
  if (value.jsonrpc === JSONRPC_VERSION) return true
  return typeof value.type === 'string' && value.type.startsWith('elysia:mcp-app:')
}

function rejectRequest(
  id: string | number | null,
  code: number,
  message: string,
  reason: McpAppSecurityViolationReason,
  detail: string,
): RejectedBridgeRequest {
  return { isOk: false, id, code, message, violation: { reason, detail } }
}

function validateBridgeMethod(
  requestId: string | number,
  method: string,
): RejectedBridgeRequest | null {
  if (ALLOWED_BRIDGE_METHODS.has(method as McpAppBridgeMethod)) return null
  const isCredentialProbe = isForbiddenHostCredentialTarget(method)
  return rejectRequest(
    requestId,
    isCredentialProbe ? JSONRPC_ERROR_FORBIDDEN : JSONRPC_ERROR_METHOD_NOT_FOUND,
    isCredentialProbe
      ? `Access to host credential method "${method}" is forbidden`
      : `Unauthorized bridge method "${method}"`,
    isCredentialProbe ? 'forbidden_credential_access' : 'unauthorized_method',
    `Rejected bridge method "${method}"`,
  )
}

function validateBridgeParams(
  requestId: string | number,
  rawParams: unknown,
):
  | { readonly isOk: true; readonly params: Readonly<Record<string, unknown>> }
  | RejectedBridgeRequest {
  if (rawParams !== undefined && !isPlainRecord(rawParams)) {
    return rejectRequest(
      requestId,
      JSONRPC_ERROR_INVALID_PARAMS,
      'JSON-RPC params must be a plain object',
      'malformed_payload',
      'Non-object JSON-RPC params rejected',
    )
  }
  const params = rawParams ?? {}
  if (hasUnsafePrototypeKey(params, 0)) {
    return rejectRequest(
      requestId,
      JSONRPC_ERROR_INVALID_PARAMS,
      'Rejected unsafe prototype key in JSON-RPC params',
      'malformed_payload',
      'Prototype pollution key rejected',
    )
  }
  return { isOk: true, params }
}

function parseIncomingJsonRpcRequest(payload: unknown): BridgeRequestParseResult {
  if (!isPlainRecord(payload) || payload.jsonrpc !== JSONRPC_VERSION) {
    return rejectRequest(
      null,
      JSONRPC_ERROR_INVALID_REQUEST,
      'Malformed JSON-RPC 2.0 request envelope',
      'malformed_payload',
      'Non-JSON-RPC 2.0 payload rejected',
    )
  }

  const requestId = isValidRpcId(payload.id) ? payload.id : null
  if (requestId === null || typeof payload.method !== 'string') {
    return rejectRequest(
      requestId,
      JSONRPC_ERROR_INVALID_REQUEST,
      'JSON-RPC 2.0 request requires valid id and string method',
      'malformed_payload',
      'Missing or invalid id/method',
    )
  }

  const methodError = validateBridgeMethod(requestId, payload.method)
  if (methodError !== null) return methodError

  const validatedParams = validateBridgeParams(requestId, payload.params)
  if (!validatedParams.isOk) return validatedParams

  return {
    isOk: true,
    request: {
      id: requestId,
      method: payload.method as McpAppBridgeMethod,
      params: validatedParams.params,
    },
  }
}

function buildErrorReply(
  id: string | number,
  code: number,
  message: string,
): McpAppJsonRpcResponse {
  return { jsonrpc: JSONRPC_VERSION, id, error: { code, message } }
}

function buildSuccessReply(id: string | number, result: unknown): McpAppJsonRpcResponse {
  return { jsonrpc: JSONRPC_VERSION, id, result }
}

function createDefaultHostRpcInvoker(basePath: string | undefined): McpAppRpcInvoker {
  const prefix = normalizeBasePath(basePath)
  return async (target, input, signal) => {
    const response = await globalThis.fetch(`${prefix}${RPC_ENDPOINT_PREFIX}${target}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': JSON_CONTENT_TYPE },
      body: JSON.stringify(input),
      signal,
    })
    const envelope = (await response.json()) as RpcResponse<unknown>
    if (!response.ok || !envelope.ok) {
      const errorMessage = !envelope.ok ? envelope.error.message : `RPC failed (${response.status})`
      throw new Error(errorMessage)
    }
    return envelope.result
  }
}

class McpAppBridgeController {
  readonly #config: BridgeSessionConfig
  readonly #pendingCalls = new Map<string | number, PendingRpcCallEntry>()
  readonly #handshakeTimerId: ReturnType<typeof setTimeout>
  #activePort: MessagePort | null = null
  #isDisposed = false
  #hasCompletedHandshake = false

  constructor(config: BridgeSessionConfig) {
    this.#config = config
    this.#handshakeTimerId = setTimeout(() => {
      if (this.#isDisposed || this.#hasCompletedHandshake) return
      this.dispose()
      this.#config.onTimeout()
    }, config.handshakeTimeoutMs)
    window.addEventListener('message', this.#onWindowMessage)
  }

  dispose(): void {
    if (this.#isDisposed) return
    this.#isDisposed = true
    clearTimeout(this.#handshakeTimerId)
    window.removeEventListener('message', this.#onWindowMessage)
    this.#closeActivePort()
    for (const entry of this.#pendingCalls.values()) {
      clearTimeout(entry.timerId)
      entry.controller.abort()
    }
    this.#pendingCalls.clear()
  }

  #safeReply(send: ReplySender, response: McpAppJsonRpcResponse): void {
    if (!this.#isDisposed) send(response)
  }

  #closeActivePort(): void {
    if (this.#activePort === null) return
    this.#activePort.onmessage = null
    this.#activePort.close()
    this.#activePort = null
  }

  #onWindowMessage = (event: MessageEvent<unknown>): void => {
    if (this.#isDisposed) return
    const iframeWindow = this.#config.getIframeWindow()
    if (iframeWindow === null || event.source !== iframeWindow) {
      if (isPotentialBridgePayload(event.data)) {
        this.#config.onSecurityViolation?.({
          reason: 'untrusted_source',
          detail: 'Rejected postMessage whose source did not match iframe.contentWindow',
        })
      }
      return
    }

    if (event.origin !== 'null' && event.origin !== '') {
      this.#config.onSecurityViolation?.({
        reason: 'untrusted_origin',
        detail: `Rejected non-opaque sandbox origin "${event.origin}"`,
      })
      return
    }

    if (isPlainRecord(event.data) && event.data.type === MCP_APP_READY_EVENT_TYPE) {
      this.#completeReadyHandshake(iframeWindow, event.data.appId)
      return
    }

    if (!this.#hasCompletedHandshake) {
      this.#rejectBeforeHandshake(iframeWindow, event.data)
      return
    }

    this.#dispatchBridgeMessage(event.data, (reply) => {
      iframeWindow.postMessage(reply, TARGET_ORIGIN_WILDCARD)
    })
  }

  #rejectBeforeHandshake(iframeWindow: Window, payload: unknown): void {
    this.#config.onSecurityViolation?.({
      reason: 'handshake_required',
      detail: 'Rejected bridge message before completing valid ready handshake',
    })
    if (isPlainRecord(payload) && payload.jsonrpc === JSONRPC_VERSION && isValidRpcId(payload.id)) {
      iframeWindow.postMessage(
        buildErrorReply(payload.id, JSONRPC_ERROR_FORBIDDEN, 'Bridge handshake not completed'),
        TARGET_ORIGIN_WILDCARD,
      )
    }
  }

  #completeReadyHandshake(iframeWindow: Window, readyAppId: unknown): void {
    if (readyAppId !== this.#config.app.appId) {
      this.#config.onSecurityViolation?.({
        reason: 'app_id_mismatch',
        detail: `Expected ready appId "${this.#config.app.appId}", received "${String(readyAppId)}"`,
      })
      return
    }

    this.#hasCompletedHandshake = true
    clearTimeout(this.#handshakeTimerId)
    this.#closeActivePort()

    const initPayload: McpAppInitHandshake = {
      type: MCP_APP_INIT_EVENT_TYPE,
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
      appId: this.#config.app.appId,
      pluginId: this.#config.app.pluginId,
      theme: { mode: this.#config.themeMode, tokens: this.#config.themeTokens },
      scope: this.#config.scope,
      allowedRpcs: this.#config.app.allowedRpcs,
      ...(this.#config.appSessionToken !== undefined
        ? { appSessionToken: this.#config.appSessionToken }
        : {}),
    }

    this.#openMessageChannel(iframeWindow, initPayload)
    this.#config.onReady()
  }

  #openMessageChannel(iframeWindow: Window, initPayload: McpAppInitHandshake): void {
    const channel = new MessageChannel()
    this.#activePort = channel.port1
    channel.port1.onmessage = (portEvent: MessageEvent<unknown>) => {
      this.#dispatchBridgeMessage(portEvent.data, (reply) => channel.port1.postMessage(reply))
    }
    channel.port1.start?.()

    try {
      iframeWindow.postMessage(initPayload, TARGET_ORIGIN_WILDCARD, [channel.port2])
    } catch {
      this.#closeActivePort()
      iframeWindow.postMessage(initPayload, TARGET_ORIGIN_WILDCARD)
    }
  }

  #dispatchBridgeMessage(payload: unknown, send: ReplySender): void {
    const parsed = parseIncomingJsonRpcRequest(payload)
    if (!parsed.isOk) {
      this.#config.onSecurityViolation?.(parsed.violation)
      if (parsed.id !== null) {
        this.#safeReply(send, buildErrorReply(parsed.id, parsed.code, parsed.message))
      }
      return
    }
    switch (parsed.request.method) {
      case 'rpc/call':
        this.#handleRpcCall(parsed.request, send)
        return
      case 'ui/resize':
        this.#handleUiResize(parsed.request, send)
        return
      case 'ui/toast':
        this.#handleUiToast(parsed.request, send)
        return
      case 'ui/open-route':
        this.#handleUiOpenRoute(parsed.request, send)
    }
  }

  #handleUiResize(request: ParsedBridgeRequest, send: ReplySender): void {
    const rawHeight = request.params.height
    if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) {
      this.#safeReply(
        send,
        buildErrorReply(request.id, JSONRPC_ERROR_INVALID_PARAMS, 'Numeric height required'),
      )
      return
    }
    const clampedHeight = clampMcpAppHeight(rawHeight)
    this.#config.onResize(clampedHeight)
    this.#safeReply(send, buildSuccessReply(request.id, { height: clampedHeight }))
  }

  #handleUiToast(request: ParsedBridgeRequest, send: ReplySender): void {
    const rawMessage = request.params.message
    const rawTone = request.params.tone ?? 'info'
    if (
      typeof rawMessage !== 'string' ||
      rawMessage.trim().length === 0 ||
      rawMessage.length > MAX_TOAST_MESSAGE_LENGTH ||
      typeof rawTone !== 'string' ||
      !ALLOWED_TOAST_TONES.has(rawTone as McpAppToastTone)
    ) {
      this.#safeReply(
        send,
        buildErrorReply(request.id, JSONRPC_ERROR_INVALID_PARAMS, 'Invalid toast payload'),
      )
      return
    }
    this.#config.onToast?.({ message: rawMessage.trim(), tone: rawTone as McpAppToastTone })
    this.#safeReply(send, buildSuccessReply(request.id, { accepted: true }))
  }

  #handleUiOpenRoute(request: ParsedBridgeRequest, send: ReplySender): void {
    const routePath = request.params.path
    if (typeof routePath !== 'string' || !isSafeRelativeRoutePath(routePath)) {
      this.#config.onSecurityViolation?.({
        reason: 'unsafe_route',
        detail: `Rejected unsafe ui/open-route path "${String(routePath)}"`,
      })
      this.#safeReply(
        send,
        buildErrorReply(request.id, JSONRPC_ERROR_FORBIDDEN, 'Unsafe route path rejected'),
      )
      return
    }
    this.#config.onOpenRoute?.(routePath)
    this.#safeReply(send, buildSuccessReply(request.id, { accepted: true }))
  }

  #rejectRpcCall(
    requestId: string | number,
    code: number,
    message: string,
    send: ReplySender,
    violation?: McpAppSecurityViolation,
  ): void {
    if (violation !== undefined) this.#config.onSecurityViolation?.(violation)
    this.#safeReply(send, buildErrorReply(requestId, code, message))
  }

  #handleRpcCall(request: ParsedBridgeRequest, send: ReplySender): void {
    const target = request.params.target
    const rawInput = request.params.input ?? {}
    if (typeof target !== 'string' || !isPlainRecord(rawInput)) {
      this.#rejectRpcCall(
        request.id,
        JSONRPC_ERROR_INVALID_PARAMS,
        'Valid target and input object required',
        send,
      )
      return
    }
    if (isForbiddenHostCredentialTarget(target)) {
      this.#rejectRpcCall(
        request.id,
        JSONRPC_ERROR_FORBIDDEN,
        'Host credential access is forbidden',
        send,
        {
          reason: 'forbidden_credential_access',
          detail: `Blocked credential RPC target "${target}"`,
        },
      )
      return
    }
    if (!isAllowedMcpRpcTarget(target, this.#config.app.allowedRpcs)) {
      this.#rejectRpcCall(
        request.id,
        JSONRPC_ERROR_FORBIDDEN,
        `RPC target "${target}" is not permitted`,
        send,
        {
          reason: 'unauthorized_rpc_target',
          detail: `RPC target "${target}" is outside allowedRpcs`,
        },
      )
      return
    }
    if (this.#pendingCalls.size >= MAX_INFLIGHT_RPC_CALLS || this.#pendingCalls.has(request.id)) {
      this.#rejectRpcCall(
        request.id,
        JSONRPC_ERROR_TOO_MANY_REQUESTS,
        'Too many concurrent or duplicate RPC calls',
        send,
      )
      return
    }
    this.#executeProxiedRpc(request.id, target, rawInput, send)
  }

  #executeProxiedRpc(
    requestId: string | number,
    target: string,
    input: Readonly<Record<string, unknown>>,
    send: ReplySender,
  ): void {
    const controller = new AbortController()
    const timerId = setTimeout(() => {
      if (!this.#pendingCalls.delete(requestId)) return
      controller.abort()
      this.#safeReply(
        send,
        buildErrorReply(requestId, JSONRPC_ERROR_TIMEOUT, `RPC "${target}" timed out`),
      )
    }, this.#config.rpcTimeoutMs)

    this.#pendingCalls.set(requestId, { controller, timerId })
    void this.#config
      .rpcInvoker(target, input, controller.signal)
      .then((result) =>
        this.#finishPendingRpc(requestId, send, buildSuccessReply(requestId, result)),
      )
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Host RPC invocation failed'
        this.#finishPendingRpc(
          requestId,
          send,
          buildErrorReply(requestId, JSONRPC_ERROR_INTERNAL, message),
        )
      })
  }

  #finishPendingRpc(
    requestId: string | number,
    send: ReplySender,
    response: McpAppJsonRpcResponse,
  ): void {
    const entry = this.#pendingCalls.get(requestId)
    if (entry === undefined) return
    clearTimeout(entry.timerId)
    this.#pendingCalls.delete(requestId)
    this.#safeReply(send, response)
  }
}

function McpAppStatusAlert(props: {
  readonly title: string
  readonly status: 'blocked' | 'timeout'
  readonly entryUrl: string
  readonly className?: string
}): JSX.Element {
  const message =
    props.status === 'blocked'
      ? `已拦截不安全的 MCP App 入口地址：${props.entryUrl}`
      : `MCP App「${props.title}」在规定时间内未完成握手，已安全卸载沙箱。`
  return (
    <div
      role="alert"
      data-mcp-app-status={props.status}
      className={`border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] rounded p-3 text-xs ${props.className ?? ''}`}
    >
      <div className="font-medium">{props.title}</div>
      <div className="mt-1 studio-mono">{message}</div>
    </div>
  )
}

interface BridgeCallbackRefs {
  readonly onInvokeRpc?: McpAppRpcInvoker
  readonly onToast?: (toast: McpAppToastPayload) => void
  readonly onOpenRoute?: (routePath: string) => void
  readonly onSecurityViolation?: (violation: McpAppSecurityViolation) => void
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
    return `${normalizeBasePath(props.basePath)}${props.app.entryUrl}`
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
      className={`border border-[var(--studio-hairline)] bg-[var(--studio-surface)] rounded overflow-hidden ${props.className ?? ''}`}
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
