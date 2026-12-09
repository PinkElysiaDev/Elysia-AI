// @vitest-environment jsdom

import type { McpAppManifestEntry } from '@elysia-ai/webui/contracts'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type JSX, useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSlotRegistry,
  defineElysiaSlotExtension,
  isSafeMcpAppEntryUrl,
  isSupportedSlotSdkVersion,
  MAX_MCP_APP_HEIGHT_PX,
  MCP_APP_IFRAME_SANDBOX,
  MCP_APP_INIT_EVENT_TYPE,
  MCP_APP_READY_EVENT_TYPE,
  McpAppSandbox,
  type McpAppSecurityViolation,
  type McpAppToastPayload,
  MIN_MCP_APP_HEIGHT_PX,
  registerExtensionSlots,
  SLOT_SDK_API_VERSION,
  type SlotContext,
  type SlotExtensionFaultEvent,
  SlotExtensionSdkError,
  SlotExtensionSdkErrorCode,
  SlotHost,
  SlotKind,
  type SlotRenderProps,
  SlotScope,
  useReadonlySlotContext,
  useSlotAbdicate,
  useSlotExtensionContext,
  useSlotTheme,
} from '../src/index.ts'

const FORBIDDEN_SANDBOX_FLAGS: readonly string[] = [
  'allow-same-origin',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-forms',
  'allow-modals',
]
const SHORT_TIMEOUT_MS = 40
const OVERSIZED_HEIGHT_PX = 9_999
const UNDERSIZED_HEIGHT_PX = 20
const UNSUPPORTED_SDK_VERSION = 99
const DEEP_POLLUTION_NESTING_LEVELS = 14
const JSONRPC_ERROR_METHOD_NOT_FOUND = -32601
const JSONRPC_ERROR_INVALID_PARAMS = -32602
const JSONRPC_ERROR_FORBIDDEN = -32003
const JSONRPC_ERROR_TIMEOUT = -32008

const DEMO_APP: McpAppManifestEntry = {
  pluginId: 'demo-plugin',
  appId: 'pr-diff',
  title: 'PR Diff Viewer',
  entryUrl: '/apps/demo-plugin/index.html',
  allowedRpcs: ['diagnostics/plugins', 'github/getPrDiff'],
  assetHash: 'sha256-demo1',
}

interface FakeIframeHandle {
  readonly fakeWindow: Window
  readonly postedMessages: Array<{
    readonly data: unknown
    readonly targetOrigin: string
    readonly transfer?: readonly unknown[]
  }>
}

function buildDeeplyNestedProtoPayload(depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
    string,
    unknown
  >
  for (let level = 0; level < depth; level += 1) {
    current = { nested: current }
  }
  return current
}

function attachFakeContentWindow(iframe: HTMLIFrameElement): FakeIframeHandle {
  const postedMessages: Array<{
    readonly data: unknown
    readonly targetOrigin: string
    readonly transfer?: readonly unknown[]
  }> = []
  const fakeWindow = {
    postMessage: (data: unknown, targetOrigin: string, transfer?: readonly unknown[]) => {
      postedMessages.push({ data, targetOrigin, transfer })
    },
  } as unknown as Window
  Object.defineProperty(iframe, 'contentWindow', {
    configurable: true,
    get: () => fakeWindow,
  })
  return { fakeWindow, postedMessages }
}

function dispatchSandboxMessage(
  source: Window | null,
  data: unknown,
  origin: string = 'null',
): void {
  const event = new MessageEvent('message', { data, origin })
  Object.defineProperty(event, 'source', { configurable: true, value: source })
  window.dispatchEvent(event)
}

function ContextInspectorSlot(): JSX.Element {
  const extCtx = useSlotExtensionContext()
  const slotCtx = useReadonlySlotContext()
  const theme = useSlotTheme()
  const abdicate = useSlotAbdicate()
  return createElement(
    'div',
    { 'data-testid': 'sdk-context-inspector' },
    createElement('span', { 'data-testid': 'sdk-entry-id' }, extCtx.entryId),
    createElement(
      'span',
      { 'data-testid': 'sdk-scope' },
      `${slotCtx.scope}:${slotCtx.platform ?? ''}`,
    ),
    createElement('span', { 'data-testid': 'sdk-theme' }, theme),
    createElement('span', { 'data-testid': 'sdk-frozen' }, String(Object.isFrozen(slotCtx))),
    createElement('button', { type: 'button', onClick: () => abdicate('yield-now') }, '主动退位'),
  )
}

function CrashingSdkSlot(): JSX.Element {
  throw new Error('Third-party extension render explosion')
}

function HealthyFallbackSlot(): JSX.Element {
  return createElement('div', { 'data-testid': 'fallback-slot' }, 'fallback-healthy')
}

function MountTrackingSdkSlot(
  props: SlotRenderProps<{ mounts: number; unmounts: number }>,
): JSX.Element {
  const tracker = props.payload
  useEffect(() => {
    tracker.mounts += 1
    return () => {
      tracker.unmounts += 1
    }
  }, [tracker])
  return createElement('div', { 'data-testid': 'tracked-sdk-slot' }, 'stable')
}

function OutsideHookProbe(): JSX.Element {
  useSlotExtensionContext()
  return createElement('div')
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('McpAppSandbox iframe Isolation & postMessage JSON-RPC 2.0 Bridge', () => {
  it('renders restricted iframe strictly with sandbox="allow-scripts" and blocks unsafe entryUrl', () => {
    const violations: McpAppSecurityViolation[] = []
    render(
      <McpAppSandbox
        app={DEMO_APP}
        onSecurityViolation={(violation) => violations.push(violation)}
      />,
    )

    const iframe = screen.getByTitle('PR Diff Viewer') as HTMLIFrameElement
    const sandboxValue = iframe.getAttribute('sandbox') ?? ''
    expect(sandboxValue).toBe(MCP_APP_IFRAME_SANDBOX)
    const sandboxTokens = sandboxValue.split(/\s+/)
    for (const forbiddenFlag of FORBIDDEN_SANDBOX_FLAGS) {
      expect(sandboxTokens).not.toContain(forbiddenFlag)
    }
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(iframe.getAttribute('src')).toBe('/apps/demo-plugin/index.html')
    expect(violations).toEqual([])

    cleanup()

    render(
      <McpAppSandbox
        app={{ ...DEMO_APP, entryUrl: 'javascript:alert(1)' }}
        onSecurityViolation={(violation) => violations.push(violation)}
      />,
    )
    expect(screen.queryByTitle('PR Diff Viewer')).toBeNull()
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(violations[0]?.reason).toBe('unsafe_entry_url')

    // Query/hash traversal & NTFS ADS suffixes must be rejected while benign query strings pass.
    expect(isSafeMcpAppEntryUrl('/apps/demo-plugin/..?x=1', 'demo-plugin')).toBe(false)
    expect(isSafeMcpAppEntryUrl('/apps/demo-plugin/sub/..#hash', 'demo-plugin')).toBe(false)
    expect(isSafeMcpAppEntryUrl('/apps/demo-plugin/.?x=1', 'demo-plugin')).toBe(false)
    expect(isSafeMcpAppEntryUrl('/apps/demo-plugin/index.html::$DATA', 'demo-plugin')).toBe(false)
    expect(isSafeMcpAppEntryUrl('/apps/demo-plugin/index.html?v=1', 'demo-plugin')).toBe(true)
  })

  it('completes ready->init handshake and proxies whitelisted JSON-RPC calls, resize clamping, toast, and route actions', async () => {
    const invokeRpc = vi.fn(async (target: string, input: Readonly<Record<string, unknown>>) => ({
      target,
      echo: input,
    }))
    const toasts: McpAppToastPayload[] = []
    const routes: string[] = []

    render(
      <McpAppSandbox
        app={DEMO_APP}
        themeMode="dark"
        themeTokens={{ '--studio-canvas': '#0c0c0e' }}
        scope={{ sessionId: 'sess-1', platform: 'onebot' }}
        appSessionToken="mcpapp_scoped_one_time"
        onInvokeRpc={invokeRpc}
        onToast={(toast) => toasts.push(toast)}
        onOpenRoute={(routePath) => routes.push(routePath)}
      />,
    )

    const iframe = screen.getByTitle('PR Diff Viewer') as HTMLIFrameElement
    const { fakeWindow, postedMessages } = attachFakeContentWindow(iframe)

    act(() => {
      dispatchSandboxMessage(fakeWindow, {
        type: MCP_APP_READY_EVENT_TYPE,
        appId: DEMO_APP.appId,
      })
    })

    expect(postedMessages).toHaveLength(1)
    expect(postedMessages[0]?.data).toMatchObject({
      type: MCP_APP_INIT_EVENT_TYPE,
      protocolVersion: '1.0',
      appId: DEMO_APP.appId,
      pluginId: DEMO_APP.pluginId,
      theme: { mode: 'dark', tokens: { '--studio-canvas': '#0c0c0e' } },
      scope: { sessionId: 'sess-1', platform: 'onebot' },
      appSessionToken: 'mcpapp_scoped_one_time',
    })

    // Verify dedicated MessageChannel port2 roundtrip as well as direct postMessage.
    const transferredPort = postedMessages[0]?.transfer?.[0] as MessagePort | undefined
    expect(transferredPort).toBeDefined()
    const portReplies: unknown[] = []
    if (transferredPort !== undefined) {
      transferredPort.onmessage = (portEvent: MessageEvent<unknown>) => {
        portReplies.push(portEvent.data)
      }
      transferredPort.postMessage({
        jsonrpc: '2.0',
        id: 'port-req-1',
        method: 'rpc/call',
        params: { target: 'diagnostics/plugins', input: { limit: 5 } },
      })
      await waitFor(() => {
        expect(portReplies).toHaveLength(1)
      })
      expect(portReplies[0]).toEqual({
        jsonrpc: '2.0',
        id: 'port-req-1',
        result: { target: 'diagnostics/plugins', echo: { limit: 5 } },
      })
      transferredPort.close()
    }

    act(() => {
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'req-1',
        method: 'rpc/call',
        params: { target: 'github/getPrDiff', input: { pr: 42 } },
      })
    })

    await waitFor(() => {
      expect(postedMessages.length).toBeGreaterThanOrEqual(2)
    })
    expect(invokeRpc).toHaveBeenCalledTimes(2)
    expect(postedMessages[1]?.data).toEqual({
      jsonrpc: '2.0',
      id: 'req-1',
      result: { target: 'github/getPrDiff', echo: { pr: 42 } },
    })

    // Height clamping [120, 2400], toast, and safe relative route.
    act(() => {
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 2,
        method: 'ui/resize',
        params: { height: OVERSIZED_HEIGHT_PX },
      })
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 3,
        method: 'ui/resize',
        params: { height: UNDERSIZED_HEIGHT_PX },
      })
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 4,
        method: 'ui/toast',
        params: { message: 'Diff loaded', tone: 'success' },
      })
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 5,
        method: 'ui/open-route',
        params: { path: '/logs' },
      })
    })

    expect(postedMessages[2]?.data).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { height: MAX_MCP_APP_HEIGHT_PX },
    })
    expect(postedMessages[3]?.data).toEqual({
      jsonrpc: '2.0',
      id: 3,
      result: { height: MIN_MCP_APP_HEIGHT_PX },
    })
    expect(iframe.style.height).toBe(`${String(MIN_MCP_APP_HEIGHT_PX)}px`)
    expect(toasts).toEqual([{ message: 'Diff loaded', tone: 'success' }])
    expect(routes).toEqual(['/logs'])
  })

  it('rejects spoofed source, non-opaque origin, unauthorized methods/RPCs, host credential probes, and malformed payloads', () => {
    const invokeRpc = vi.fn(async () => ({ ok: true }))
    const violations: McpAppSecurityViolation[] = []
    // Even if a misconfigured app listed secrets/listKeys, the bridge must still block it.
    const appWithMistakenSecretRpc: McpAppManifestEntry = {
      ...DEMO_APP,
      allowedRpcs: ['diagnostics/plugins', 'secrets/listKeys'],
    }

    render(
      <McpAppSandbox
        app={appWithMistakenSecretRpc}
        onInvokeRpc={invokeRpc}
        onSecurityViolation={(violation) => violations.push(violation)}
      />,
    )

    const iframe = screen.getByTitle('PR Diff Viewer') as HTMLIFrameElement
    const { fakeWindow, postedMessages } = attachFakeContentWindow(iframe)
    const spoofedWindow = { postMessage: vi.fn() } as unknown as Window

    // Pre-handshake & mismatched-appId handshake must reject even whitelisted RPCs.
    act(() => {
      dispatchSandboxMessage(fakeWindow, {
        type: MCP_APP_READY_EVENT_TYPE,
        appId: 'wrong-app-id',
      })
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'pre-handshake-rpc',
        method: 'rpc/call',
        params: { target: 'diagnostics/plugins' },
      })
    })
    expect(invokeRpc).not.toHaveBeenCalled()
    expect(violations.map((item) => item.reason)).toEqual(['app_id_mismatch', 'handshake_required'])
    expect(postedMessages.at(-1)?.data).toMatchObject({
      jsonrpc: '2.0',
      id: 'pre-handshake-rpc',
      error: { code: JSONRPC_ERROR_FORBIDDEN },
    })

    // Complete legitimate handshake, then run adversarial payload probes.
    violations.length = 0
    postedMessages.length = 0
    act(() => {
      dispatchSandboxMessage(fakeWindow, {
        type: MCP_APP_READY_EVENT_TYPE,
        appId: DEMO_APP.appId,
      })
    })
    postedMessages.length = 0

    act(() => {
      // 1. Spoofed source window
      dispatchSandboxMessage(spoofedWindow, {
        jsonrpc: '2.0',
        id: 'spoof',
        method: 'rpc/call',
        params: { target: 'diagnostics/plugins' },
      })
      // 2. Non-opaque origin
      dispatchSandboxMessage(
        fakeWindow,
        {
          jsonrpc: '2.0',
          id: 'bad-origin',
          method: 'rpc/call',
          params: { target: 'diagnostics/plugins' },
        },
        'https://evil.example',
      )
      // 3. Unauthorized bridge method
      dispatchSandboxMessage(fakeWindow, { jsonrpc: '2.0', id: 'bad-method', method: 'admin/exec' })
      // 4. Host token/cookie probe method
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'steal-cookie',
        method: 'host/getCookie',
      })
      // 5. Forbidden credential RPC target (even if listed in allowedRpcs)
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'steal-secret',
        method: 'rpc/call',
        params: { target: 'secrets/listKeys' },
      })
      // 6. Unlisted RPC target
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'unlisted-rpc',
        method: 'rpc/call',
        params: { target: 'config/patch', input: {} },
      })
      // 7. Shallow & deeply nested (>12 levels) prototype pollution payloads
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'proto-pollute',
        method: 'rpc/call',
        params: JSON.parse(
          '{"target":"diagnostics/plugins","__proto__":{"polluted":true}}',
        ) as Record<string, unknown>,
      })
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'deep-proto-pollute',
        method: 'rpc/call',
        params: {
          target: 'diagnostics/plugins',
          input: buildDeeplyNestedProtoPayload(DEEP_POLLUTION_NESTING_LEVELS),
        },
      })
      // 8. Unsafe external, query/hash traversal, and encoded traversal routes
      for (const [idx, unsafeRoute] of [
        '//evil.example/phish',
        '/..?next=https://evil.example',
        '/..#evil',
        '/%2e%2e/admin',
        '/foo/%5c/evil',
        '/%2f/evil.example',
      ].entries()) {
        dispatchSandboxMessage(fakeWindow, {
          jsonrpc: '2.0',
          id: `unsafe-route-${String(idx)}`,
          method: 'ui/open-route',
          params: { path: unsafeRoute },
        })
      }
    })

    expect(invokeRpc).not.toHaveBeenCalled()
    expect(violations.map((item) => item.reason)).toEqual([
      'untrusted_source',
      'untrusted_origin',
      'unauthorized_method',
      'forbidden_credential_access',
      'forbidden_credential_access',
      'unauthorized_rpc_target',
      'malformed_payload',
      'malformed_payload',
      'unsafe_route',
      'unsafe_route',
      'unsafe_route',
      'unsafe_route',
      'unsafe_route',
      'unsafe_route',
    ])

    const repliesById = new Map(
      postedMessages.map((entry) => {
        const msg = entry.data as {
          readonly id: string
          readonly error?: { readonly code: number }
        }
        return [msg.id, msg.error?.code]
      }),
    )
    expect(repliesById.get('bad-method')).toBe(JSONRPC_ERROR_METHOD_NOT_FOUND)
    expect(repliesById.get('steal-cookie')).toBe(JSONRPC_ERROR_FORBIDDEN)
    expect(repliesById.get('steal-secret')).toBe(JSONRPC_ERROR_FORBIDDEN)
    expect(repliesById.get('unlisted-rpc')).toBe(JSONRPC_ERROR_FORBIDDEN)
    expect(repliesById.get('proto-pollute')).toBe(JSONRPC_ERROR_INVALID_PARAMS)
    expect(repliesById.get('deep-proto-pollute')).toBe(JSONRPC_ERROR_INVALID_PARAMS)
    expect(repliesById.get('unsafe-route-0')).toBe(JSONRPC_ERROR_FORBIDDEN)
    expect(repliesById.get('unsafe-route-3')).toBe(JSONRPC_ERROR_FORBIDDEN)
    expect(repliesById.get('unsafe-route-5')).toBe(JSONRPC_ERROR_FORBIDDEN)
  })

  it('enforces RPC timeouts, handshake timeouts, and cleans up listeners/aborts in-flight RPCs on unmount', () => {
    vi.useFakeTimers()
    const capturedSignals: AbortSignal[] = []
    const hangingRpc = vi.fn(
      (_target: string, _input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
        capturedSignals.push(signal)
        return new Promise<never>(() => undefined)
      },
    )

    const view = render(
      <McpAppSandbox
        app={DEMO_APP}
        onInvokeRpc={hangingRpc}
        handshakeTimeoutMs={SHORT_TIMEOUT_MS * 10}
        rpcTimeoutMs={SHORT_TIMEOUT_MS}
      />,
    )
    const iframe = screen.getByTitle('PR Diff Viewer') as HTMLIFrameElement
    const { fakeWindow, postedMessages } = attachFakeContentWindow(iframe)

    act(() => {
      dispatchSandboxMessage(fakeWindow, { type: MCP_APP_READY_EVENT_TYPE, appId: DEMO_APP.appId })
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'slow-1',
        method: 'rpc/call',
        params: { target: 'diagnostics/plugins' },
      })
    })
    expect(capturedSignals[0]?.aborted).toBe(false)

    act(() => {
      vi.advanceTimersByTime(SHORT_TIMEOUT_MS)
    })
    expect(capturedSignals[0]?.aborted).toBe(true)
    expect(postedMessages.at(-1)?.data).toMatchObject({
      jsonrpc: '2.0',
      id: 'slow-1',
      error: { code: JSONRPC_ERROR_TIMEOUT },
    })

    // Start a second in-flight RPC, then unmount -> aborts cleanly and detaches listener.
    act(() => {
      dispatchSandboxMessage(fakeWindow, {
        jsonrpc: '2.0',
        id: 'inflight-unmount',
        method: 'rpc/call',
        params: { target: 'diagnostics/plugins' },
      })
    })
    expect(capturedSignals[1]?.aborted).toBe(false)
    view.unmount()
    expect(capturedSignals[1]?.aborted).toBe(true)

    const countBefore = hangingRpc.mock.calls.length
    dispatchSandboxMessage(fakeWindow, {
      jsonrpc: '2.0',
      id: 'after-unmount',
      method: 'rpc/call',
      params: { target: 'diagnostics/plugins' },
    })
    expect(hangingRpc.mock.calls.length).toBe(countBefore)

    // Handshake timeout disposes window listener immediately, unmounts iframe, and renders alert.
    const postTimeoutViolations: McpAppSecurityViolation[] = []
    render(
      <McpAppSandbox
        app={DEMO_APP}
        handshakeTimeoutMs={SHORT_TIMEOUT_MS}
        onSecurityViolation={(violation) => postTimeoutViolations.push(violation)}
      />,
    )
    act(() => {
      vi.advanceTimersByTime(SHORT_TIMEOUT_MS)
    })
    expect(screen.queryByTitle('PR Diff Viewer')).toBeNull()
    expect(screen.getByRole('alert').getAttribute('data-mcp-app-status')).toBe('timeout')

    dispatchSandboxMessage(null, {
      jsonrpc: '2.0',
      id: 'after-timeout',
      method: 'rpc/call',
      params: { target: 'diagnostics/plugins' },
    })
    expect(postTimeoutViolations).toEqual([])
  })
})

describe('SlotCore Third-Party Extension SDK (slots/sdk.ts)', () => {
  it('enforces SDK version negotiation and validates extension manifests fail-closed', () => {
    expect(isSupportedSlotSdkVersion(SLOT_SDK_API_VERSION)).toBe(true)
    expect(isSupportedSlotSdkVersion(UNSUPPORTED_SDK_VERSION)).toBe(false)

    expect(() =>
      defineElysiaSlotExtension({
        sdkVersion: UNSUPPORTED_SDK_VERSION,
        pluginId: 'future-plugin',
        assetHash: 'h1',
        slots: [
          {
            slotId: 'panel',
            targetSlot: 'dashboard.widgets',
            kind: SlotKind.LIST,
            scope: SlotScope.ROOT,
            component: HealthyFallbackSlot,
          },
        ],
      }),
    ).toThrow(SlotExtensionSdkError)

    try {
      defineElysiaSlotExtension({
        sdkVersion: UNSUPPORTED_SDK_VERSION,
        pluginId: 'future-plugin',
        assetHash: 'h1',
        slots: [
          {
            slotId: 'panel',
            targetSlot: 'dashboard.widgets',
            kind: SlotKind.LIST,
            scope: SlotScope.ROOT,
            component: HealthyFallbackSlot,
          },
        ],
      })
    } catch (error: unknown) {
      expect((error as SlotExtensionSdkError).code).toBe(
        SlotExtensionSdkErrorCode.VERSION_UNSUPPORTED,
      )
    }

    expect(() =>
      defineElysiaSlotExtension({
        sdkVersion: SLOT_SDK_API_VERSION,
        pluginId: '../evil-plugin',
        assetHash: 'h1',
        slots: [
          {
            slotId: 'panel',
            targetSlot: 'dashboard.widgets',
            kind: SlotKind.LIST,
            scope: SlotScope.ROOT,
            component: HealthyFallbackSlot,
          },
        ],
      }),
    ).toThrow(SlotExtensionSdkError)

    expect(() =>
      defineElysiaSlotExtension({
        sdkVersion: SLOT_SDK_API_VERSION,
        pluginId: 'dup-plugin',
        assetHash: 'h1',
        slots: [
          {
            slotId: 'same',
            targetSlot: 'dashboard.widgets',
            kind: SlotKind.LIST,
            scope: SlotScope.ROOT,
            component: HealthyFallbackSlot,
          },
          {
            slotId: 'same',
            targetSlot: 'dashboard.widgets',
            kind: SlotKind.LIST,
            scope: SlotScope.ROOT,
            component: HealthyFallbackSlot,
          },
        ],
      }),
    ).toThrow(SlotExtensionSdkError)
  })

  it('registers extensions with frozen read-only context hooks, L1 zero-unmount stability, and throws outside slots', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(() => render(<OutsideHookProbe />)).toThrow(SlotExtensionSdkError)

    const registry = createSlotRegistry()
    const channelCtx: SlotContext = {
      scope: SlotScope.CHANNEL,
      platform: 'onebot',
      channelId: 'c-42',
    }
    const extension = defineElysiaSlotExtension({
      sdkVersion: SLOT_SDK_API_VERSION,
      pluginId: 'third-party-ext',
      assetHash: 'v1-abc',
      slots: [
        {
          slotId: 'inspector',
          targetSlot: 'channel.header',
          kind: SlotKind.SINGLE,
          scope: SlotScope.CHANNEL,
          priority: 100,
          component: ContextInspectorSlot,
        },
        {
          slotId: 'tracker',
          targetSlot: 'channel.widgets',
          kind: SlotKind.LIST,
          scope: SlotScope.CHANNEL,
          component: MountTrackingSdkSlot,
        },
      ],
    })

    const tracker = { mounts: 0, unmounts: 0 }
    registry.register({
      pluginId: 'core',
      slotId: 'fallback',
      assetHash: 'v1',
      targetSlot: 'channel.header',
      kind: SlotKind.SINGLE,
      scope: SlotScope.CHANNEL,
      priority: 10,
      component: HealthyFallbackSlot,
    })
    const handle = registerExtensionSlots(extension, {
      registry,
      getTheme: () => 'dark',
    })

    render(
      <div>
        <SlotHost
          registry={registry}
          targetSlot="channel.header"
          kind={SlotKind.SINGLE}
          context={channelCtx}
        />
        <SlotHost
          registry={registry}
          targetSlot="channel.widgets"
          kind={SlotKind.LIST}
          context={channelCtx}
          payload={tracker}
        />
      </div>,
    )

    expect(screen.getByTestId('sdk-entry-id').textContent).toBe('third-party-ext:inspector:v1-abc')
    expect(screen.getByTestId('sdk-scope').textContent).toBe('channel:onebot')
    expect(screen.getByTestId('sdk-theme').textContent).toBe('dark')
    expect(screen.getByTestId('sdk-frozen').textContent).toBe('true')

    // Voluntary abdication yields cleanly to core fallback.
    fireEvent.click(screen.getByText('主动退位'))
    expect(screen.getByTestId('fallback-slot')).toBeTruthy()
    handle.dispose()

    // Default-theme registration preserves wrapper identity across L1 reloads (zero unmounts).
    const reloadTracker = { mounts: 0, unmounts: 0 }
    const reloadExt = defineElysiaSlotExtension({
      sdkVersion: SLOT_SDK_API_VERSION,
      pluginId: 'stable-ext',
      assetHash: 'hash-same',
      slots: [
        {
          slotId: 'widget',
          targetSlot: 'reload.widgets',
          kind: SlotKind.LIST,
          scope: SlotScope.ROOT,
          component: MountTrackingSdkSlot,
        },
      ],
    })
    const firstHandle = registerExtensionSlots(reloadExt, { registry })
    render(
      <SlotHost
        registry={registry}
        targetSlot="reload.widgets"
        kind={SlotKind.LIST}
        context={{ scope: SlotScope.ROOT }}
        payload={reloadTracker}
      />,
    )
    act(() => {
      const nextHandle = registerExtensionSlots(reloadExt, { registry })
      firstHandle.dispose()
      nextHandle.dispose()
    })
    expect(reloadTracker.mounts).toBe(1)
  })

  it('automatically abdicates extensions faulting in either render or when() predicate without breaking host slots', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const registry = createSlotRegistry()
    const faults: SlotExtensionFaultEvent[] = []
    const rootCtx: SlotContext = { scope: SlotScope.ROOT }

    registry.register({
      pluginId: 'core',
      slotId: 'safe-fallback',
      assetHash: 'v1',
      targetSlot: 'single.slot',
      kind: SlotKind.SINGLE,
      scope: SlotScope.ROOT,
      priority: 1,
      component: HealthyFallbackSlot,
    })

    const faultyExtension = defineElysiaSlotExtension({
      sdkVersion: SLOT_SDK_API_VERSION,
      pluginId: 'buggy-ext',
      assetHash: 'v1',
      slots: [
        {
          slotId: 'render-crash',
          targetSlot: 'single.slot',
          kind: SlotKind.SINGLE,
          scope: SlotScope.ROOT,
          priority: 100,
          component: CrashingSdkSlot,
        },
        {
          slotId: 'predicate-crash',
          targetSlot: 'list.slot',
          kind: SlotKind.LIST,
          scope: SlotScope.ROOT,
          when: () => {
            throw new Error('Broken predicate boom')
          },
          component: HealthyFallbackSlot,
        },
      ],
    })

    const handle = registerExtensionSlots(faultyExtension, {
      registry,
      onSlotFault: (fault) => faults.push(fault),
    })

    render(
      <div>
        <SlotHost
          registry={registry}
          targetSlot="single.slot"
          kind={SlotKind.SINGLE}
          context={rootCtx}
        />
        <SlotHost
          registry={registry}
          targetSlot="list.slot"
          kind={SlotKind.LIST}
          context={rootCtx}
        />
      </div>,
    )

    expect(screen.getByTestId('fallback-slot')).toBeTruthy()
    expect(registry.isAbdicated('buggy-ext:render-crash:v1')).toBe(true)
    expect(registry.isAbdicated('buggy-ext:predicate-crash:v1')).toBe(true)
    expect(faults).toHaveLength(2)
    expect(faults.map((item) => `${item.slotId}:${item.phase}`).sort()).toEqual([
      'predicate-crash:predicate',
      'render-crash:render',
    ])

    handle.dispose()
  })
})
