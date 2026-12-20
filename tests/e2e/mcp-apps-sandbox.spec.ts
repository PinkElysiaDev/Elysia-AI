import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  ConfigServiceImpl,
  createKernel,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { WebuiServiceImpl } from '@elysia-ai/webui'
import { expect, type Page, test } from '@playwright/test'

const CONFIG_FILENAME = 'elysia.config.json'
const SECRETS_REL_PATH = 'data/secrets.json'
const APP_ASSETS_REL_DIR = 'apps/demo-app'
const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const JSON_INDENT_SPACES = 2
const DEMO_PLUGIN_ID = 'demo-app'
const DEMO_APP_ID = 'sandbox-probe'
const DEMO_APP_TITLE = 'Sandbox Probe App'
const DEMO_ASSET_HASH = 'e2e-mode-b-v1'
const EXPECTED_SANDBOX_ATTR = 'allow-scripts'
const JSONRPC_FORBIDDEN_CODE = -32003
const HTTP_STATUS_OK = 200
const FORBIDDEN_SANDBOX_FLAGS: readonly string[] = [
  'allow-same-origin',
  'allow-top-navigation',
  'allow-popups',
  'allow-forms',
  'allow-modals',
]
const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface SandboxProbeReport {
  readonly origin: string
  readonly parentDocOutcome: string
  readonly cookieOutcome: string
  readonly localStorageOutcome: string
  readonly protocolVersion: string
  readonly hasSessionToken: boolean
  readonly allowedRpcOk: boolean
  readonly allowedRpcItemCount: number
  readonly unauthorizedRpcErrorCode: number | null
  readonly credentialProbeErrorCode: number | null
  readonly unauthorizedMethodErrorCode: number | null
  readonly externalFetchOutcome: string
  readonly cspViolatedDirectives: readonly string[]
}

interface ManagedMcpSandboxServer {
  readonly baseUrl: string
  readonly bootstrapToken: string
  stop(): Promise<void>
}

function buildModeBIndexHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="UTF-8"><title>Sandbox Probe App</title></head>',
    '<body>',
    '<div id="probe-status">booting</div>',
    '<pre id="probe-report"></pre>',
    `<script type="module" src="/apps/${DEMO_PLUGIN_ID}/app.js"></script>`,
    '</body>',
    '</html>',
  ].join('\n')
}

const MODE_B_PROBE_HELPERS_JS = `
const statusEl = document.getElementById('probe-status')
const reportEl = document.getElementById('probe-report')

function probeParentDoc() {
  try {
    void window.parent.document.title
    return 'leaked'
  } catch (err) {
    return err instanceof Error ? err.name : 'Error'
  }
}

function probeCookies() {
  try {
    return document.cookie === '' ? 'empty' : 'leaked:' + document.cookie
  } catch (err) {
    return err instanceof Error ? err.name : 'Error'
  }
}

function probeLocalStorage() {
  try {
    void window.localStorage.length
    return 'leaked'
  } catch (err) {
    return err instanceof Error ? err.name : 'Error'
  }
}

const cspViolations = []
window.addEventListener('securitypolicyviolation', (ev) => {
  cspViolations.push(String(ev.effectiveDirective || ev.violatedDirective || 'unknown'))
})

async function probeExternalNetwork() {
  try {
    await fetch('https://example.com/elysia-csp-probe')
    return 'leaked'
  } catch (err) {
    // Yield briefly so Chromium delivers the async securitypolicyviolation event before snapshot.
    await new Promise((resolve) => setTimeout(resolve, 60))
    return err instanceof Error ? err.name : 'BlockedError'
  }
}

function sendBridgeRequest(port, request) {
  return new Promise((resolve) => {
    const handler = (event) => {
      if (event.data && event.data.id === request.id) {
        port.removeEventListener('message', handler)
        resolve(event.data)
      }
    }
    port.addEventListener('message', handler)
    port.postMessage(request)
  })
}
`

const MODE_B_BRIDGE_RUNNER_JS = `
window.addEventListener('message', async (event) => {
  const data = event.data
  if (!data || data.type !== 'elysia:mcp-app:init') return
  const port = event.ports && event.ports[0]
  if (!port) return
  port.start()

  const allowedResp = await sendBridgeRequest(port, {
    jsonrpc: '2.0',
    id: 'req-allowed',
    method: 'rpc/call',
    params: { target: 'diagnostics/plugins', input: {} },
  })
  const unauthorizedRpcResp = await sendBridgeRequest(port, {
    jsonrpc: '2.0',
    id: 'req-unauth-rpc',
    method: 'rpc/call',
    params: { target: 'config/getMasked', input: {} },
  })
  const credentialResp = await sendBridgeRequest(port, {
    jsonrpc: '2.0',
    id: 'req-cred',
    method: 'rpc/call',
    params: { target: 'secrets/listKeys', input: {} },
  })
  const unauthorizedMethodResp = await sendBridgeRequest(port, {
    jsonrpc: '2.0',
    id: 'req-bad-method',
    method: 'host/stealCookie',
    params: {},
  })

  const externalFetchOutcome = await probeExternalNetwork()

  const report = {
    origin: window.origin,
    parentDocOutcome: probeParentDoc(),
    cookieOutcome: probeCookies(),
    localStorageOutcome: probeLocalStorage(),
    protocolVersion: data.protocolVersion,
    hasSessionToken: typeof data.appSessionToken === 'string' && data.appSessionToken.length > 0,
    allowedRpcOk: Boolean(allowedResp.result && Array.isArray(allowedResp.result.items)),
    allowedRpcItemCount: Array.isArray(allowedResp.result?.items) ? allowedResp.result.items.length : -1,
    unauthorizedRpcErrorCode: unauthorizedRpcResp.error?.code ?? null,
    credentialProbeErrorCode: credentialResp.error?.code ?? null,
    unauthorizedMethodErrorCode: unauthorizedMethodResp.error?.code ?? null,
    externalFetchOutcome,
    cspViolatedDirectives: cspViolations,
  }
  reportEl.textContent = JSON.stringify(report)
  statusEl.textContent = 'done'
})

window.parent.postMessage({ type: 'elysia:mcp-app:ready', appId: '${DEMO_APP_ID}' }, '*')
`

function buildModeBAppScript(): string {
  return `${MODE_B_PROBE_HELPERS_JS}\n${MODE_B_BRIDGE_RUNNER_JS}`
}

async function prepareMcpWorkspace(): Promise<{
  readonly workspace: TempWorkspace
  readonly assetDir: string
}> {
  const configDoc = {
    schemaVersion: 1,
    webui: {
      enabled: true,
      host: LOOPBACK_HOST,
      port: DEFAULT_CONFIG_PORT,
      auth: { mode: 'both' },
    },
    entries: [],
  }
  const workspace = await createTempWorkspace({
    prefix: 'elysia-pw-mcp-sandbox-',
    files: {
      [CONFIG_FILENAME]: `${JSON.stringify(configDoc, null, JSON_INDENT_SPACES)}\n`,
      [SECRETS_REL_PATH]: JSON.stringify({ version: 1, secrets: {} }, null, JSON_INDENT_SPACES),
    },
  })
  try {
    const assetDir = workspace.resolvePath(APP_ASSETS_REL_DIR)
    await mkdir(assetDir, { recursive: true })
    await writeFile(path.join(assetDir, 'index.html'), buildModeBIndexHtml(), 'utf8')
    await writeFile(path.join(assetDir, 'app.js'), buildModeBAppScript(), 'utf8')
    return { workspace, assetDir }
  } catch (error: unknown) {
    await workspace.cleanup().catch(() => {})
    throw error
  }
}

function registerDemoModeBApp(webui: WebuiServiceImpl, assetDir: string): void {
  webui.registerMcpApp({
    pluginId: DEMO_PLUGIN_ID,
    appId: DEMO_APP_ID,
    title: DEMO_APP_TITLE,
    assetDir,
    entryHtml: 'index.html',
    allowedRpcs: ['diagnostics/plugins'],
    assetHash: DEMO_ASSET_HASH,
    bundleMode: 'esm',
  })
  webui.registerSlot({
    pluginId: DEMO_PLUGIN_ID,
    slotId: 'sandbox-probe-slot',
    targetSlot: 'studio.mcpApps',
    title: DEMO_APP_TITLE,
    order: 1,
    assetHash: DEMO_ASSET_HASH,
    kind: 'mcp-app',
    mcpAppId: DEMO_APP_ID,
  })
}

async function startMcpSandboxServer(): Promise<ManagedMcpSandboxServer> {
  const { workspace, assetDir } = await prepareMcpWorkspace()
  const configPath = workspace.resolvePath(CONFIG_FILENAME)
  const kernel: KernelHandle = createKernel({
    rootDir: workspace.rootDir,
    configPath,
    logDestination: SILENT_LOG_DESTINATION,
  })
  try {
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath: workspace.resolvePath(SECRETS_REL_PATH),
        redactor: kernel.redactor,
      }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspace.rootDir,
      }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
        rootDir: workspace.rootDir,
        host: LOOPBACK_HOST,
        port: EPHEMERAL_PORT,
        logBuffer: kernel.logBuffer,
        redactor: kernel.redactor,
      }),
    )
    const webui = kernel.root.get('webui', true) as WebuiServiceImpl
    registerDemoModeBApp(webui, assetDir)
    const baseUrl = webui.baseUrl
    const bootstrapToken = webui.auth.getGeneratedBootstrapToken()
    if (baseUrl === null || bootstrapToken === null) {
      throw new Error('Expected WebuiServiceImpl to bind baseUrl and bootstrapToken')
    }
    return {
      baseUrl,
      bootstrapToken,
      async stop(): Promise<void> {
        try {
          if (!kernel.isShuttingDown()) {
            await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
          }
        } finally {
          await workspace.cleanup()
        }
      },
    }
  } catch (error: unknown) {
    if (!kernel.isShuttingDown()) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 }).catch(() => {})
    }
    await workspace.cleanup().catch(() => {})
    throw error
  }
}

async function signInAndOpenExtensions(page: Page, server: ManagedMcpSandboxServer): Promise<void> {
  await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('引导令牌或 API Token').fill(server.bootstrapToken)
  await page.getByRole('button', { name: '登录控制台' }).click()
  await expect(page.getByTestId('ws-status-indicator')).toHaveAttribute('data-status', 'connected')
  await page.getByRole('button', { name: '扩展工作区' }).click()
}

test.describe('MCP Apps Browser Sandbox Isolation (Mode B ESM)', () => {
  let server: ManagedMcpSandboxServer | null = null

  test.afterEach(async () => {
    if (server !== null) {
      await server.stop()
      server = null
    }
  })

  test('enforces opaque-origin iframe sandbox, blocks DOM/cookie/storage access, and mediates JSON-RPC bridge', async ({
    page,
  }) => {
    server = await startMcpSandboxServer()

    // Verify Mode B static ESM CSP carries zero 'unsafe-inline' and blocks all outbound network (connect-src 'none').
    const appDocResponse = await fetch(`${server.baseUrl}/apps/${DEMO_PLUGIN_ID}/index.html`)
    expect(appDocResponse.status).toBe(HTTP_STATUS_OK)
    const cspHeader = appDocResponse.headers.get('content-security-policy') ?? ''
    expect(cspHeader).not.toContain('unsafe-inline')
    expect(cspHeader).toContain("connect-src 'none'")

    let interceptedExternalRequests = 0
    await page.route('https://example.com/**', async (route) => {
      interceptedExternalRequests += 1
      await route.abort()
    })

    await signInAndOpenExtensions(page, server)

    const iframeLocator = page.locator(`iframe[title="${DEMO_APP_TITLE}"]`)
    await expect(iframeLocator).toBeVisible()
    const sandboxAttr = (await iframeLocator.getAttribute('sandbox')) ?? ''
    expect(sandboxAttr).toBe(EXPECTED_SANDBOX_ATTR)
    for (const forbidden of FORBIDDEN_SANDBOX_FLAGS) {
      expect(sandboxAttr.split(/\s+/)).not.toContain(forbidden)
    }
    expect(await iframeLocator.getAttribute('referrerpolicy')).toBe('no-referrer')

    const sandboxFrame = page.frameLocator(`iframe[title="${DEMO_APP_TITLE}"]`)
    await expect(sandboxFrame.locator('#probe-status')).toHaveText('done')
    const rawReport = (await sandboxFrame.locator('#probe-report').textContent()) ?? '{}'
    const report = JSON.parse(rawReport) as SandboxProbeReport

    expect(report.origin).toBe('null')
    expect(report.parentDocOutcome).toBe('SecurityError')
    expect(report.localStorageOutcome).toBe('SecurityError')
    expect(['SecurityError', 'empty']).toContain(report.cookieOutcome)
    expect(report.cookieOutcome).not.toContain('elysia_session')
    expect(report.protocolVersion).toBe('1.0')
    expect(report.hasSessionToken).toBe(true)
    expect(report.allowedRpcOk).toBe(true)
    expect(report.allowedRpcItemCount).toBeGreaterThanOrEqual(0)
    expect(report.unauthorizedRpcErrorCode).toBe(JSONRPC_FORBIDDEN_CODE)
    expect(report.credentialProbeErrorCode).toBe(JSONRPC_FORBIDDEN_CODE)
    expect(report.unauthorizedMethodErrorCode).toBe(JSONRPC_FORBIDDEN_CODE)
    expect(report.externalFetchOutcome).not.toBe('leaked')
    expect(report.cspViolatedDirectives.some((d) => d.includes('connect-src'))).toBe(true)
    expect(interceptedExternalRequests).toBe(0)
    await expect(page.getByText(/扩展安全拦截/)).toBeVisible()
  })
})
