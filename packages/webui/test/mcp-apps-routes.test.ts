import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildMcpAppCspHeader,
  type McpAppsIssueSessionTokenOutput,
  type McpAppsListOutput,
  type McpAppsVerifySessionTokenOutput,
  WEBUI_SESSION_COOKIE_NAME,
  WebuiServiceImpl,
} from '../src/index.ts'

const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const INITIAL_CLOCK_MS = 1_765_174_200_000
const SHORT_TOKEN_TTL_MS = 10_000
const EXPIRED_ADVANCE_MS = 15_000
const SENTINEL_SECRET_TEXT = 'OUTSIDE-TOP-SECRET-991122'
const ALLOWED_CDN_ORIGIN = 'https://cdn.example.com'

interface McpTestHarness {
  readonly rootDir: string
  readonly kernel: KernelHandle
  readonly webui: WebuiServiceImpl
  readonly baseUrl: string
  readonly ownerCookie: string
  advanceTime(deltaMs: number): void
}

const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanup = activeCleanups.pop()
    await cleanup?.()
  }
})

async function createMcpAppsHarness(): Promise<McpTestHarness> {
  let currentTimeMs = INITIAL_CLOCK_MS
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-mcp-apps-'))
  const configPath = path.join(rootDir, 'elysia.config.json')
  const secretsPath = path.join(rootDir, 'data', 'secrets.json')
  await mkdir(path.dirname(secretsPath), { recursive: true })
  await writeFile(secretsPath, JSON.stringify({ version: 1, secrets: {} }, null, 2), 'utf8')
  await writeFile(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        webui: {
          enabled: true,
          host: LOOPBACK_HOST,
          port: DEFAULT_CONFIG_PORT,
          auth: { mode: 'both' },
        },
        entries: [],
      },
      null,
      2,
    ),
    'utf8',
  )

  const kernel = createKernel({
    rootDir,
    configPath,
    logDestination: { write: () => undefined },
  })
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: kernel.redactor,
    }),
  )
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, { rootDir }),
  )
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
      rootDir,
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
      logBuffer: kernel.logBuffer,
      redactor: kernel.redactor,
      now: () => currentTimeMs,
    }),
  )

  const webui = kernel.root.get('webui', true) as WebuiServiceImpl
  const baseUrl = webui.baseUrl
  const bootstrapToken = webui.auth.getGeneratedBootstrapToken()
  if (baseUrl === null || bootstrapToken === null) {
    throw new Error('Expected WebuiServiceImpl to bind baseUrl and issue bootstrapToken')
  }

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: bootstrapToken }),
  })
  expect(loginRes.status).toBe(200)
  const ownerCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

  activeCleanups.push(async () => {
    await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    await rm(rootDir, { recursive: true, force: true })
  })

  return {
    rootDir,
    kernel,
    webui,
    baseUrl,
    ownerCookie,
    advanceTime: (deltaMs: number) => {
      currentTimeMs += deltaMs
    },
  }
}

async function callControlPlaneRpc<TResult>(
  baseUrl: string,
  rpcPath: string,
  input: unknown,
  headers?: Readonly<Record<string, string>>,
): Promise<{
  readonly status: number
  readonly body: { readonly ok: boolean; readonly result?: TResult }
}> {
  const response = await fetch(`${baseUrl}/api/rpc/${rpcPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      ...headers,
    },
    body: JSON.stringify(input),
  })
  const body = (await response.json()) as { readonly ok: boolean; readonly result?: TResult }
  return { status: response.status, body }
}

function sendRawHttpGet(
  baseUrl: string,
  rawPath: string,
  headers?: Readonly<Record<string, string>>,
): Promise<{
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly body: string
}> {
  const parsed = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        method: 'GET',
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function createSampleAppAssets(rootDir: string): Promise<{
  readonly modeADir: string
  readonly modeBDir: string
}> {
  const modeADir = path.join(rootDir, 'apps-mode-a')
  const modeBDir = path.join(rootDir, 'apps-mode-b')
  const outsideDir = path.join(rootDir, 'outside-secret-dir')
  await mkdir(modeADir, { recursive: true })
  await mkdir(modeBDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  await writeFile(
    path.join(modeADir, 'index.html'),
    '<!doctype html><html><body><script>window.parent.postMessage({type:"elysia:mcp-app:ready"},"*")</script></body></html>',
    'utf8',
  )
  await writeFile(
    path.join(modeBDir, 'index.html'),
    '<!doctype html><html><body><script type="module" src="/apps/esm-plugin/main.js"></script></body></html>',
    'utf8',
  )
  await writeFile(path.join(modeBDir, 'main.js'), 'export const appReady = true\n', 'utf8')
  await writeFile(path.join(rootDir, 'outside-secret.txt'), SENTINEL_SECRET_TEXT, 'utf8')
  await writeFile(path.join(outsideDir, 'leak.txt'), SENTINEL_SECRET_TEXT, 'utf8')

  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(outsideDir, path.join(modeBDir, 'linked-out'), linkType)
  return { modeADir, modeBDir }
}

describe('MCP Apps /apps/:pluginId/* Security, Dual-Mode CSP, Tokens & Lifecycle', () => {
  it('enforces dual-mode CSP (Mode A inline HTML vs Mode B static ESM with zero unsafe-inline) and strict security headers', async () => {
    const harness = await createMcpAppsHarness()
    const { modeADir, modeBDir } = await createSampleAppAssets(harness.rootDir)

    harness.webui.registerMcpApp({
      pluginId: 'inline-plugin',
      appId: 'inline-viewer',
      title: 'Inline Viewer',
      assetDir: modeADir,
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'hash-a1',
      bundleMode: 'singlefile',
    })
    harness.webui.registerMcpApp({
      pluginId: 'esm-plugin',
      appId: 'esm-viewer',
      title: 'ESM Viewer',
      assetDir: modeBDir,
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'hash-b1',
      bundleMode: 'esm',
      cspWhitelist: { scriptSrc: [ALLOWED_CDN_ORIGIN] },
    })

    const modeARes = await fetch(`${harness.baseUrl}/apps/inline-plugin/index.html`)
    expect(modeARes.status).toBe(200)
    const modeACsp = modeARes.headers.get('content-security-policy') ?? ''
    expect(modeACsp).toContain("default-src 'none'")
    expect(modeACsp).toContain("object-src 'none'")
    expect(modeACsp).toContain("base-uri 'none'")
    expect(modeACsp).toContain("form-action 'none'")
    expect(modeACsp).toContain("connect-src 'none'")
    expect(modeACsp).toContain("script-src 'unsafe-inline'")
    expect(modeARes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(modeARes.headers.get('referrer-policy')).toBe('no-referrer')
    expect(modeARes.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(modeARes.headers.get('cache-control')).toBe('no-store')
    expect(modeARes.headers.get('set-cookie')).toBeNull()

    const modeBRes = await fetch(`${harness.baseUrl}/apps/esm-plugin/main.js`)
    expect(modeBRes.status).toBe(200)
    expect(modeBRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    const modeBCsp = modeBRes.headers.get('content-security-policy') ?? ''
    expect(modeBCsp).toContain("default-src 'none'")
    expect(modeBCsp).toContain("object-src 'none'")
    expect(modeBCsp).toContain("base-uri 'none'")
    expect(modeBCsp).toContain("form-action 'none'")
    expect(modeBCsp).toContain("connect-src 'none'")
    expect(modeBCsp).toContain(
      `script-src 'self' ${harness.baseUrl}/apps/esm-plugin/ ${ALLOWED_CDN_ORIGIN}`,
    )
    expect(modeBCsp).not.toContain("'unsafe-inline'")
    expect(modeBCsp).not.toContain("'unsafe-eval'")
    expect(modeBRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(modeBRes.headers.get('referrer-policy')).toBe('no-referrer')
    expect(modeBRes.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(modeBRes.headers.get('cache-control')).toBe('no-store')
    expect(modeBRes.headers.get('set-cookie')).toBeNull()

    const headRes = await fetch(`${harness.baseUrl}/apps/esm-plugin/main.js`, { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe('')
    expect(headRes.headers.get('content-security-policy')).toBe(modeBCsp)

    const postRes = await fetch(`${harness.baseUrl}/apps/esm-plugin/main.js`, { method: 'POST' })
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get('allow')).toBe('GET, HEAD')
    expect(postRes.headers.get('set-cookie')).toBeNull()
  })

  it('rejects unsafe registration whitelist sources, forbidden credential RPCs, and escaping entryHtml', async () => {
    const harness = await createMcpAppsHarness()
    const { modeBDir } = await createSampleAppAssets(harness.rootDir)

    expect(() =>
      harness.webui.registerMcpApp({
        pluginId: 'bad-csp',
        appId: 'app-1',
        title: 'Bad CSP',
        assetDir: modeBDir,
        allowedRpcs: ['diagnostics/plugins'],
        assetHash: 'h1',
        bundleMode: 'esm',
        cspWhitelist: { scriptSrc: ["'unsafe-inline'"] },
      }),
    ).toThrow(/unsafe MCP App CSP/i)

    expect(() =>
      harness.webui.registerMcpApp({
        pluginId: 'bad-rpc',
        appId: 'app-1',
        title: 'Bad RPC',
        assetDir: modeBDir,
        allowedRpcs: ['secrets/setKey'],
        assetHash: 'h1',
      }),
    ).toThrow(/Disallowed or malformed MCP App RPC/i)

    expect(() =>
      harness.webui.registerMcpApp({
        pluginId: 'bad-entry',
        appId: 'app-1',
        title: 'Bad Entry',
        assetDir: modeBDir,
        entryHtml: '../outside-secret.txt',
        allowedRpcs: ['diagnostics/plugins'],
        assetHash: 'h1',
      }),
    ).toThrow(/escapes assetDir/i)

    const pureEsmCsp = buildMcpAppCspHeader('demo', 'esm', 'https://studio.example.com')
    expect(pureEsmCsp).not.toContain("'unsafe-inline'")
    expect(pureEsmCsp).toContain("script-src 'self' https://studio.example.com/apps/demo/")
  })

  it('blocks raw .., encoded traversal, double-encoding, null bytes, malformed URI, and symlink/junction escapes', async () => {
    const harness = await createMcpAppsHarness()
    const { modeBDir } = await createSampleAppAssets(harness.rootDir)

    harness.webui.registerMcpApp({
      pluginId: 'esm-plugin',
      appId: 'esm-viewer',
      title: 'ESM Viewer',
      assetDir: modeBDir,
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'hash-b1',
      bundleMode: 'esm',
    })

    const rawDotDot = await sendRawHttpGet(
      harness.baseUrl,
      '/apps/esm-plugin/../outside-secret.txt',
    )
    expect(rawDotDot.status).toBe(403)
    expect(rawDotDot.body).not.toContain(SENTINEL_SECRET_TEXT)

    const rawCrossRouteEscape = await sendRawHttpGet(
      harness.baseUrl,
      '/apps/esm-plugin/../../healthz',
    )
    expect(rawCrossRouteEscape.status).toBe(403)

    const wireEncodedTraversal = await sendRawHttpGet(
      harness.baseUrl,
      '/apps/esm-plugin/%2e%2e/outside-secret.txt',
    )
    expect(wireEncodedTraversal.status).toBe(403)
    expect(wireEncodedTraversal.body).not.toContain(SENTINEL_SECRET_TEXT)

    const fetchEncodedTraversal = await fetch(
      `${harness.baseUrl}/apps/esm-plugin/%2e%2e/outside-secret.txt`,
    )
    expect([403, 404]).toContain(fetchEncodedTraversal.status)
    expect(await fetchEncodedTraversal.text()).not.toContain(SENTINEL_SECRET_TEXT)

    const doubleEncoded = await fetch(
      `${harness.baseUrl}/apps/esm-plugin/%252e%252e/outside-secret.txt`,
    )
    expect(doubleEncoded.status).toBe(403)
    expect(await doubleEncoded.text()).not.toContain(SENTINEL_SECRET_TEXT)

    const backslashTraversal = await fetch(
      `${harness.baseUrl}/apps/esm-plugin/..%5coutside-secret.txt`,
    )
    expect(backslashTraversal.status).toBe(403)
    expect(await backslashTraversal.text()).not.toContain(SENTINEL_SECRET_TEXT)

    const nullByteRes = await fetch(`${harness.baseUrl}/apps/esm-plugin/index.html%00.txt`)
    expect(nullByteRes.status).toBe(403)

    const malformedEncoding = await fetch(`${harness.baseUrl}/apps/esm-plugin/%E0%A4%A`)
    expect(malformedEncoding.status).toBe(400)

    const symlinkEscape = await fetch(`${harness.baseUrl}/apps/esm-plugin/linked-out/leak.txt`)
    expect(symlinkEscape.status).toBe(403)
    expect(await symlinkEscape.text()).not.toContain(SENTINEL_SECRET_TEXT)

    // Windows NTFS Alternate Data Streams (::$DATA) and encoded colons must be blocked.
    const adsHtmlRes = await sendRawHttpGet(harness.baseUrl, '/apps/esm-plugin/index.html::$DATA')
    expect(adsHtmlRes.status).toBe(403)
    const adsJsRes = await sendRawHttpGet(harness.baseUrl, '/apps/esm-plugin/main.js::$DATA')
    expect(adsJsRes.status).toBe(403)
    const encodedAdsRes = await sendRawHttpGet(
      harness.baseUrl,
      '/apps/esm-plugin/index.html%3a%3a$DATA',
    )
    expect(encodedAdsRes.status).toBe(403)

    // Disallowed Host headers must be rejected (preventing CSP Host injection / DNS rebinding),
    // while Origin: null from opaque sandboxed iframes remains permitted on valid loopback hosts.
    const spoofedHostRes = await sendRawHttpGet(harness.baseUrl, '/apps/esm-plugin/index.html', {
      Host: 'attacker.evil',
    })
    expect(spoofedHostRes.status).toBe(403)
    expect(spoofedHostRes.headers['content-security-policy']).toBeUndefined()
    expect(spoofedHostRes.headers['set-cookie']).toBeUndefined()

    const opaqueOriginRes = await sendRawHttpGet(harness.baseUrl, '/apps/esm-plugin/main.js', {
      Origin: 'null',
    })
    expect(opaqueOriginRes.status).toBe(200)
    expect(opaqueOriginRes.headers['access-control-allow-origin']).toBe('*')
    expect(opaqueOriginRes.headers['content-security-policy']).not.toContain("'unsafe-inline'")
  })

  it('replaces duplicate (pluginId, appId) registrations atomically without stale shadowing or zombie routes', async () => {
    const harness = await createMcpAppsHarness()
    const v1Dir = path.join(harness.rootDir, 'dup-v1')
    const v2Dir = path.join(harness.rootDir, 'dup-v2')
    await mkdir(v1Dir, { recursive: true })
    await mkdir(v2Dir, { recursive: true })
    await writeFile(path.join(v1Dir, 'index.html'), '<html>V1_STALE_INLINE</html>', 'utf8')
    await writeFile(path.join(v2Dir, 'index.html'), '<html>V2_ESM_FRESH</html>', 'utf8')

    const disposeV1 = harness.webui.registerMcpApp({
      pluginId: 'dup',
      appId: 'panel',
      title: 'Dup Panel V1',
      assetDir: v1Dir,
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'h-v1',
      bundleMode: 'singlefile',
    })
    const v1TokenRes = await callControlPlaneRpc<McpAppsIssueSessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/issueSessionToken',
      { pluginId: 'dup', appId: 'panel' },
      { Cookie: harness.ownerCookie },
    )
    expect(v1TokenRes.status).toBe(200)

    const disposeV2 = harness.webui.registerMcpApp({
      pluginId: 'dup',
      appId: 'panel',
      title: 'Dup Panel V2',
      assetDir: v2Dir,
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'h-v2',
      bundleMode: 'esm',
    })

    const allList = await callControlPlaneRpc<McpAppsListOutput>(
      harness.baseUrl,
      'mcpApps/list',
      {},
      { Cookie: harness.ownerCookie },
    )
    const filteredList = await callControlPlaneRpc<McpAppsListOutput>(
      harness.baseUrl,
      'mcpApps/list',
      { pluginId: 'dup' },
      { Cookie: harness.ownerCookie },
    )
    expect(allList.body.result?.items).toHaveLength(1)
    expect(filteredList.body.result?.items).toHaveLength(1)
    expect(filteredList.body.result?.items[0]?.bundleMode).toBe('esm')

    const activeRes = await fetch(`${harness.baseUrl}/apps/dup/index.html`)
    expect(activeRes.status).toBe(200)
    expect(await activeRes.text()).toContain('V2_ESM_FRESH')
    expect(activeRes.headers.get('content-security-policy')).not.toContain("'unsafe-inline'")

    // Old V1 token was revoked on replacement; stale V1 disposer must not affect V2 or V2 tokens.
    const staleTokenCheck = await callControlPlaneRpc<McpAppsVerifySessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/verifySessionToken',
      {
        pluginId: 'dup',
        appId: 'panel',
        appSessionToken: v1TokenRes.body.result?.appSessionToken ?? '',
      },
      { Cookie: harness.ownerCookie },
    )
    expect(staleTokenCheck.status).toBe(401)

    const v2TokenRes = await callControlPlaneRpc<McpAppsIssueSessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/issueSessionToken',
      { pluginId: 'dup', appId: 'panel' },
      { Cookie: harness.ownerCookie },
    )
    disposeV1()
    expect((await fetch(`${harness.baseUrl}/apps/dup/index.html`)).status).toBe(200)

    const v2TokenVerify = await callControlPlaneRpc<McpAppsVerifySessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/verifySessionToken',
      {
        pluginId: 'dup',
        appId: 'panel',
        appSessionToken: v2TokenRes.body.result?.appSessionToken ?? '',
      },
      { Cookie: harness.ownerCookie },
    )
    expect(v2TokenVerify.status).toBe(200)

    // Disposing V2 must leave zero descriptors and zero zombie V1 route.
    disposeV2()
    const afterDisposeRes = await fetch(`${harness.baseUrl}/apps/dup/index.html`)
    expect(afterDisposeRes.status).toBe(404)
    expect(harness.webui.mcpApps.listDescriptors()).toEqual([])
    expect(harness.webui.mcpApps.listDescriptors('dup')).toEqual([])
  })

  it('isolates admin cookies from /apps/, gates mcpApps/* RPCs to authenticated operators, and enforces one-time scoped appSessionToken', async () => {
    const harness = await createMcpAppsHarness()
    const { modeADir, modeBDir } = await createSampleAppAssets(harness.rootDir)

    harness.webui.registerMcpApp({
      pluginId: 'alpha',
      appId: 'viewer',
      title: 'Alpha Viewer',
      assetDir: modeADir,
      allowedRpcs: ['diagnostics/plugins'],
      assetHash: 'h-alpha',
    })
    harness.webui.registerMcpApp({
      pluginId: 'beta',
      appId: 'viewer',
      title: 'Beta Viewer',
      assetDir: modeBDir,
      allowedRpcs: ['system/health'],
      assetHash: 'h-beta',
      bundleMode: 'esm',
    })

    // Unauthenticated callers cannot query MCP Apps list or issue tokens.
    const anonList = await callControlPlaneRpc<McpAppsListOutput>(
      harness.baseUrl,
      'mcpApps/list',
      {},
    )
    expect(anonList.status).toBe(401)
    const anonToken = await callControlPlaneRpc<McpAppsIssueSessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/issueSessionToken',
      { pluginId: 'alpha', appId: 'viewer' },
    )
    expect(anonToken.status).toBe(401)

    // Authenticated operator retrieves sanitized descriptors (zero assetDir leak).
    const authedList = await callControlPlaneRpc<McpAppsListOutput>(
      harness.baseUrl,
      'mcpApps/list',
      {},
      { Cookie: harness.ownerCookie },
    )
    expect(authedList.status).toBe(200)
    expect(authedList.body.result?.items).toHaveLength(2)
    expect(JSON.stringify(authedList.body.result)).not.toContain(modeADir)

    // Sending admin cookie to /apps/:pluginId/* never sets cookies or alters static payload.
    const withAdminCookie = await fetch(`${harness.baseUrl}/apps/alpha/index.html`, {
      headers: { Cookie: harness.ownerCookie },
    })
    const withoutCookie = await fetch(`${harness.baseUrl}/apps/alpha/index.html`)
    expect(withAdminCookie.status).toBe(200)
    expect(withAdminCookie.headers.get('set-cookie')).toBeNull()
    expect(await withAdminCookie.text()).toBe(await withoutCookie.text())

    // Issue short-lived single-app one-time bridge token.
    const issued = await callControlPlaneRpc<McpAppsIssueSessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/issueSessionToken',
      { pluginId: 'alpha', appId: 'viewer', ttlMs: SHORT_TOKEN_TTL_MS },
      { Cookie: harness.ownerCookie },
    )
    expect(issued.status).toBe(200)
    const token = issued.body.result?.appSessionToken ?? ''
    expect(token.startsWith('mcpapp_')).toBe(true)
    expect(issued.body.result?.isOneTime).toBe(true)

    // appSessionToken cannot authenticate admin RPC endpoints via Bearer or Cookie.
    const bearerProbe = await callControlPlaneRpc(
      harness.baseUrl,
      'system/manifest',
      {},
      {
        Authorization: `Bearer ${token}`,
      },
    )
    expect(bearerProbe.status).toBe(401)
    const cookieProbe = await callControlPlaneRpc(
      harness.baseUrl,
      'system/manifest',
      {},
      {
        Cookie: `${WEBUI_SESSION_COOKIE_NAME}=${token}`,
      },
    )
    expect(cookieProbe.status).toBe(401)

    // Cross-app token verification must fail closed.
    const wrongAppVerify = await callControlPlaneRpc<McpAppsVerifySessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/verifySessionToken',
      { pluginId: 'beta', appId: 'viewer', appSessionToken: token },
      { Cookie: harness.ownerCookie },
    )
    expect(wrongAppVerify.status).toBe(401)

    // First valid consumption succeeds; immediate replay fails.
    const firstVerify = await callControlPlaneRpc<McpAppsVerifySessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/verifySessionToken',
      { pluginId: 'alpha', appId: 'viewer', appSessionToken: token },
      { Cookie: harness.ownerCookie },
    )
    expect(firstVerify.status).toBe(200)
    expect(firstVerify.body.result?.isValid).toBe(true)

    const replayVerify = await callControlPlaneRpc<McpAppsVerifySessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/verifySessionToken',
      { pluginId: 'alpha', appId: 'viewer', appSessionToken: token },
      { Cookie: harness.ownerCookie },
    )
    expect(replayVerify.status).toBe(401)

    // Token expires automatically after TTL.
    const expiring = await callControlPlaneRpc<McpAppsIssueSessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/issueSessionToken',
      { pluginId: 'alpha', appId: 'viewer', ttlMs: SHORT_TOKEN_TTL_MS },
      { Cookie: harness.ownerCookie },
    )
    harness.advanceTime(EXPIRED_ADVANCE_MS)
    const expiredVerify = await callControlPlaneRpc<McpAppsVerifySessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/verifySessionToken',
      {
        pluginId: 'alpha',
        appId: 'viewer',
        appSessionToken: expiring.body.result?.appSessionToken ?? '',
      },
      { Cookie: harness.ownerCookie },
    )
    expect(expiredVerify.status).toBe(401)
  })

  it('automatically unmounts /apps/:pluginId/* and revokes active tokens when owning plugin unloads', async () => {
    const harness = await createMcpAppsHarness()
    const { modeADir } = await createSampleAppAssets(harness.rootDir)

    const pluginFiber = harness.kernel.root.plugin({
      name: 'temp-mcp-plugin',
      inject: ['webui'],
      apply(ctx: Context) {
        ctx.webui.registerMcpApp({
          pluginId: 'temp-plugin',
          appId: 'panel',
          title: 'Temporary Panel',
          assetDir: modeADir,
          allowedRpcs: ['diagnostics/plugins'],
          assetHash: 'h-temp',
        })
      },
    })

    const beforeRes = await fetch(`${harness.baseUrl}/apps/temp-plugin/index.html`)
    expect(beforeRes.status).toBe(200)

    const issued = await callControlPlaneRpc<McpAppsIssueSessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/issueSessionToken',
      { pluginId: 'temp-plugin', appId: 'panel' },
      { Cookie: harness.ownerCookie },
    )
    expect(issued.status).toBe(200)

    await Promise.resolve(pluginFiber.dispose())

    const afterUnloadRes = await fetch(`${harness.baseUrl}/apps/temp-plugin/index.html`)
    expect(afterUnloadRes.status).toBe(404)

    const afterList = await callControlPlaneRpc<McpAppsListOutput>(
      harness.baseUrl,
      'mcpApps/list',
      { pluginId: 'temp-plugin' },
      { Cookie: harness.ownerCookie },
    )
    expect(afterList.body.result?.items).toEqual([])

    const revokedVerify = await callControlPlaneRpc<McpAppsVerifySessionTokenOutput>(
      harness.baseUrl,
      'mcpApps/verifySessionToken',
      {
        pluginId: 'temp-plugin',
        appId: 'panel',
        appSessionToken: issued.body.result?.appSessionToken ?? '',
      },
      { Cookie: harness.ownerCookie },
    )
    expect(revokedVerify.status).toBe(401)
  })
})
