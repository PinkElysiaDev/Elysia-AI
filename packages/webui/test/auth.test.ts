import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  createKernel,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import {
  hashApiTokenSha256,
  isIpInTrustedProxies,
  RpcAccessLevel,
  readHeaderValue,
  stripAdminCredentialsFromHeaders,
  verifyScryptHash,
  WEBUI_SESSION_COOKIE_NAME,
  WebuiAuthManager,
  WebuiErrorCode,
  WebuiRole,
  WebuiServiceImpl,
} from '../src/index.ts'

const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const TEST_ADMIN_TOKEN_REF = `${'$'}{secret:test.apiKey}`
const LOGIN_LOCKOUT_ATTEMPTS = 5
const LOCKOUT_ADVANCE_MS = 16 * 60 * 1_000
const TEST_SECRET_VALUE = 'sk-test-998877-super-secret'

interface TestWebuiHarness {
  readonly rootDir: string
  readonly kernel: KernelHandle
  readonly webui: WebuiServiceImpl
  readonly baseUrl: string
  readonly bootstrapToken: string
  cleanup(): Promise<void>
}

const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()
    try {
      await fn?.()
    } catch {
      // Ensure remaining temp dirs and kernels still tear down cleanly.
    }
  }
})

async function createAuthHarness(options?: {
  readonly authMode?: 'token' | 'cookie' | 'both'
  readonly trustedProxies?: readonly string[]
  readonly allowedOrigins?: readonly string[]
  readonly now?: () => number
}): Promise<TestWebuiHarness> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-auth-'))
  activeCleanups.push(() =>
    rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  )
  const configPath = path.join(rootDir, 'elysia.config.json')
  const secretsPath = path.join(rootDir, 'data', 'secrets.json')
  await mkdir(path.dirname(secretsPath), { recursive: true })
  await writeFile(
    secretsPath,
    JSON.stringify({ version: 1, secrets: { 'test.apiKey': TEST_SECRET_VALUE } }, null, 2),
    'utf8',
  )
  await writeFile(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        webui: {
          enabled: true,
          host: LOOPBACK_HOST,
          port: DEFAULT_CONFIG_PORT,
          auth: { mode: options?.authMode ?? 'both', adminToken: TEST_ADMIN_TOKEN_REF },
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
  activeCleanups.push(async () => {
    if (!kernel.isShuttingDown()) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  })
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: kernel.redactor,
    }),
  )
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
      rootDir,
    }),
  )
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
      rootDir,
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
      logBuffer: kernel.logBuffer,
      redactor: kernel.redactor,
      trustedProxies: options?.trustedProxies,
      allowedOrigins: options?.allowedOrigins,
      now: options?.now,
    }),
  )

  const webui = kernel.root.get('webui', true) as WebuiServiceImpl
  const baseUrl = webui.baseUrl
  const bootstrapToken = webui.auth.getGeneratedBootstrapToken()
  if (baseUrl === null || bootstrapToken === null) {
    throw new Error('Expected WebuiServiceImpl to bind baseUrl and issue bootstrapToken')
  }

  const cleanup = async (): Promise<void> => {
    if (!kernel.isShuttingDown()) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
    await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  return { rootDir, kernel, webui, baseUrl, bootstrapToken, cleanup }
}

function extractSessionCookiePair(setCookieHeader: string | null): string {
  if (setCookieHeader === null) throw new Error('Expected Set-Cookie header')
  return setCookieHeader.split(';')[0] ?? ''
}

async function loginAsCookie(
  baseUrl: string,
  payload: { readonly token: string } | { readonly username: string; readonly password: string },
): Promise<{ readonly cookiePair: string; readonly rawSetCookie: string }> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify(payload),
  })
  expect(response.status).toBe(200)
  const rawSetCookie = response.headers.get('set-cookie')
  expect(rawSetCookie).not.toBeNull()
  return {
    cookiePair: extractSessionCookiePair(rawSetCookie),
    rawSetCookie: rawSetCookie ?? '',
  }
}

describe('WebuiAuthManager & Control Plane Security Boundaries', () => {
  it('initializes standalone data/webui-auth.json with scrypt hashes and supports L2 cookie continuity', async () => {
    const harness = await createAuthHarness()
    const authFilePath = path.join(harness.rootDir, 'data', 'webui-auth.json')
    const rawDisk = JSON.parse(await readFile(authFilePath, 'utf8')) as {
      readonly version: number
      readonly cookieSigningKey: string
      readonly bootstrapTokenHash: string | null
    }

    expect(rawDisk.version).toBe(1)
    expect(rawDisk.bootstrapTokenHash).toMatch(/^scrypt\$N=16384,r=8,p=1\$/)
    expect(await verifyScryptHash(harness.bootstrapToken, rawDisk.bootstrapTokenHash ?? '')).toBe(
      true,
    )

    const { cookiePair, rawSetCookie } = await loginAsCookie(harness.baseUrl, {
      token: harness.bootstrapToken,
    })
    expect(rawSetCookie).toContain('HttpOnly')
    expect(rawSetCookie).toContain('SameSite=Lax')

    // Simulate L2 restart with a fresh WebuiAuthManager instance loading the same auth file.
    const reloadedAuth = new WebuiAuthManager({ authFilePath })
    await reloadedAuth.loadOrInitialize()
    const rehydrated = await reloadedAuth.authenticateRequest({ cookie: cookiePair })
    expect(rehydrated?.role).toBe(WebuiRole.OWNER)

    // Set up password owner user via /api/auth/setup -> clears one-time bootstrap token.
    const setupRes = await fetch(`${harness.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: harness.baseUrl,
      },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword#2026' }),
    })
    expect(setupRes.status).toBe(200)
    expect(harness.webui.auth.isBootstrapPending()).toBe(false)

    // Existing 7-day bootstrap_owner cookie must immediately become 401 once owner is created.
    const staleBootstrapCookieRes = await fetch(`${harness.baseUrl}/api/manifest`, {
      headers: { Cookie: cookiePair },
    })
    expect(staleBootstrapCookieRes.status).toBe(401)

    // Bootstrap token must now be rejected.
    const staleBootstrapRes = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: harness.baseUrl },
      body: JSON.stringify({ token: harness.bootstrapToken }),
    })
    expect(staleBootstrapRes.status).toBe(401)

    // Password login works, and logout revokes the session cookie immediately.
    const ownerSession = await loginAsCookie(harness.baseUrl, {
      username: 'admin',
      password: 'StrongPassword#2026',
    })
    const logoutRes = await fetch(`${harness.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: ownerSession.cookiePair, Origin: harness.baseUrl },
    })
    expect(logoutRes.status).toBe(200)

    const afterLogoutRes = await fetch(`${harness.baseUrl}/api/manifest`, {
      headers: { Cookie: ownerSession.cookiePair },
    })
    expect(afterLogoutRes.status).toBe(401)
  })

  it('enforces fail-closed owner/observer RBAC at the gateway before invoking write handlers', async () => {
    const harness = await createAuthHarness()
    await harness.webui.auth.upsertUser('viewer', 'ObserverPass#2026', WebuiRole.OBSERVER)
    const { record, plaintextToken } = await harness.webui.auth.createApiToken(
      'ci-observer',
      WebuiRole.OBSERVER,
    )
    expect(record.tokenHash).toBe(hashApiTokenSha256(plaintextToken))

    let defaultOwnerHandlerCalls = 0
    harness.webui.registerRpc({
      namespace: 'security',
      method: 'defaultOwnerWrite',
      summary: 'Omits access field to verify default fail-closed owner enforcement',
      input: z.object({}).strict().prefault({}),
      output: z.object({ ok: z.boolean() }),
      handler: () => {
        defaultOwnerHandlerCalls += 1
        return { ok: true }
      },
    })

    const observerSession = await loginAsCookie(harness.baseUrl, {
      username: 'viewer',
      password: 'ObserverPass#2026',
    })

    // Observer is allowed on read-only endpoints.
    const healthRes = await fetch(`${harness.baseUrl}/api/rpc/system/health`, {
      method: 'POST',
      headers: { Cookie: observerSession.cookiePair, Origin: harness.baseUrl },
      body: '{}',
    })
    expect(healthRes.status).toBe(200)

    // Observer is blocked 403 WEBUI_FORBIDDEN on all write and default-access RPCs.
    const forbiddenTargets = [
      { path: '/api/rpc/config/patch', body: { expectedRev: 1, summary: 'x', edits: [] } },
      { path: '/api/rpc/secrets/setKey', body: { key: 'k', value: 'v' } },
      { path: '/api/rpc/plugins/reload', body: { id: 'p1' } },
      { path: '/api/rpc/security/defaultOwnerWrite', body: {} },
    ]
    for (const target of forbiddenTargets) {
      const response = await fetch(`${harness.baseUrl}${target.path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: observerSession.cookiePair,
          Origin: harness.baseUrl,
        },
        body: JSON.stringify(target.body),
      })
      expect(response.status).toBe(403)
      const body = (await response.json()) as { readonly error: { readonly code: string } }
      expect(body.error.code).toBe(WebuiErrorCode.FORBIDDEN)
    }
    expect(defaultOwnerHandlerCalls).toBe(0)

    // Observer Bearer API token works on GET /api/manifest and is denied on owner writes.
    const bearerManifestRes = await fetch(`${harness.baseUrl}/api/manifest`, {
      headers: { Authorization: `Bearer ${plaintextToken}` },
    })
    expect(bearerManifestRes.status).toBe(200)
    const bearerWriteRes = await fetch(`${harness.baseUrl}/api/rpc/security/defaultOwnerWrite`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${plaintextToken}` },
      body: '{}',
    })
    expect(bearerWriteRes.status).toBe(403)
    expect(defaultOwnerHandlerCalls).toBe(0)
  })

  it('blocks CSRF cross-origin or missing Origin headers, DNS rebinding Host, and untrusted proxy spoofing', async () => {
    let clockMs = 1_765_000_000_000
    const harness = await createAuthHarness({
      allowedOrigins: ['https://console.elysia.local'],
      now: () => clockMs,
    })
    const { cookiePair } = await loginAsCookie(harness.baseUrl, { token: harness.bootstrapToken })

    // Cross-origin CSRF attack rejected with 403 WEBUI_ORIGIN_REJECTED.
    const evilOriginRes = await fetch(`${harness.baseUrl}/api/rpc/config/patch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ expectedRev: 1, summary: 'csrf', edits: [] }),
    })
    expect(evilOriginRes.status).toBe(403)
    const evilBody = (await evilOriginRes.json()) as { readonly error: { readonly code: string } }
    expect(evilBody.error.code).toBe(WebuiErrorCode.ORIGIN_REJECTED)

    // Missing Origin header on cookie-authenticated mutation rejected with 403 WEBUI_ORIGIN_REJECTED.
    const missingOriginRes = await fetch(`${harness.baseUrl}/api/rpc/config/patch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
      },
      body: JSON.stringify({ expectedRev: 1, summary: 'no-origin', edits: [] }),
    })
    expect(missingOriginRes.status).toBe(403)

    // Explicitly whitelisted Origin passes security guard.
    const allowedOriginRes = await fetch(`${harness.baseUrl}/api/rpc/system/health`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: 'https://console.elysia.local' },
      body: '{}',
    })
    expect(allowedOriginRes.status).toBe(200)

    // DNS rebinding Host check rejects unknown Host directly on Hono app (both RPC and /api/auth/status).
    const dnsRebindRes = await harness.webui.honoApp.fetch(
      new Request('http://attacker.evil:5140/api/rpc/system/health', {
        method: 'POST',
        headers: { Host: 'attacker.evil:5140', Cookie: cookiePair, Origin: harness.baseUrl },
        body: '{}',
      }),
    )
    expect(dnsRebindRes.status).toBe(403)

    const statusDnsRebindRes = await harness.webui.honoApp.fetch(
      new Request('http://attacker.evil:5140/api/auth/status', {
        method: 'GET',
        headers: { Host: 'attacker.evil:5140' },
      }),
    )
    expect(statusDnsRebindRes.status).toBe(403)

    // Trusted proxy CIDR matching and spoofing defense.
    expect(isIpInTrustedProxies('127.0.0.1', ['127.0.0.1/32'])).toBe(true)
    expect(isIpInTrustedProxies('::ffff:10.0.4.12', ['10.0.0.0/8'])).toBe(true)
    expect(isIpInTrustedProxies('192.168.1.5', ['10.0.0.0/8'])).toBe(false)

    const untrustedNet = harness.webui.auth.resolveNetworkContext(
      {
        host: '127.0.0.1:5140',
        'x-forwarded-for': '203.0.113.9',
        'x-forwarded-proto': 'https',
      },
      '198.51.100.2',
    )
    expect(untrustedNet.remoteIp).toBe('198.51.100.2')
    expect(untrustedNet.isSecure).toBe(false)

    // Trusted proxy honors forwarded headers and issues Secure session cookies.
    const trustedHarness = await createAuthHarness({ trustedProxies: ['127.0.0.1/32'] })
    const trustedLogin = await fetch(`${trustedHarness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: trustedHarness.baseUrl.replace('http://', 'https://'),
        'X-Forwarded-For': '203.0.113.42',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ token: trustedHarness.bootstrapToken }),
    })
    expect(trustedLogin.status).toBe(200)
    expect(trustedLogin.headers.get('set-cookie')).toContain('Secure')

    // Sliding-window brute-force rate limiting (5 failures -> 429 lockout, clock advance recovers).
    for (let attempt = 0; attempt < LOGIN_LOCKOUT_ATTEMPTS; attempt += 1) {
      const failed = await fetch(`${harness.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: harness.baseUrl },
        body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
      })
      expect(failed.status).toBe(401)
    }
    const lockedRes = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: harness.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
    })
    expect(lockedRes.status).toBe(429)

    clockMs += LOCKOUT_ADVANCE_MS
    const afterLockoutRes = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: harness.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
    })
    expect(afterLockoutRes.status).toBe(401)
  })

  it('enforces registerPublicApp path whitelist, strips admin cookies/auth, and closes public WS on dispose', async () => {
    const harness = await createAuthHarness()
    const { cookiePair } = await loginAsCookie(harness.baseUrl, { token: harness.bootstrapToken })
    const dummyApp = new Hono()

    const forbiddenPaths = [
      '/',
      '/api',
      '/api/rpc',
      '/apps/demo',
      '/healthz',
      '/readyz',
      '/public/other-plugin',
      '/public/../api',
    ]
    for (const forbidden of forbiddenPaths) {
      expect(() =>
        harness.webui.registerPublicApp(forbidden, dummyApp, { pluginId: 'live-studio' }),
      ).toThrowError(/reserved|must live under|traversal/i)
    }
    // Fail-closed: /public/<pluginId> without explicit options.pluginId must be rejected.
    expect(() => harness.webui.registerPublicApp('/public/victim', dummyApp)).toThrowError(
      /must live under/i,
    )

    // Multi-Cookie array headers must join with '; ' so elysia_session can never escape.
    const arrayCookieHeaders = {
      cookie: ['theme=dark', `${WEBUI_SESSION_COOKIE_NAME}=forged.sig`, 'lang=zh'],
      authorization: [`Bearer ${TEST_SECRET_VALUE}`],
    }
    expect(readHeaderValue(arrayCookieHeaders, 'cookie')).toContain(
      `${WEBUI_SESSION_COOKIE_NAME}=forged.sig`,
    )
    const strippedHeaders = stripAdminCredentialsFromHeaders(arrayCookieHeaders)
    expect(strippedHeaders.get('cookie')).toBe('theme=dark; lang=zh')
    expect(strippedHeaders.get('authorization')).toBeNull()

    // Empty frameAncestors must map fail-closed to "frame-ancestors 'none'".
    const isolatedApp = new Hono()
    isolatedApp.get('/ping', (c) => c.text('ok'))
    const disposeIsolated = harness.webui.registerPublicApp('/public/isolated', isolatedApp, {
      pluginId: 'isolated',
      frameAncestors: [],
    })
    const isolatedRes = await fetch(`${harness.baseUrl}/public/isolated/ping`)
    expect(isolatedRes.status).toBe(200)
    expect(isolatedRes.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    disposeIsolated()

    let seenCookieHeader: string | null = 'UNSET'
    let seenAuthHeader: string | null = 'UNSET'
    let seenOverlayToken: string | null = null
    let seenWsCookie: string | readonly string[] | undefined = 'UNSET'

    const overlayApp = new Hono()
    overlayApp.get('/view', (c) => {
      seenCookieHeader = c.req.header('cookie') ?? null
      seenAuthHeader = c.req.header('authorization') ?? null
      seenOverlayToken = c.req.header('x-overlay-token') ?? null
      return c.json({ ok: true })
    })

    const overlayWss = new WebSocketServer({ noServer: true })
    const disposeOverlay = harness.webui.registerPublicApp('/overlay', overlayApp, {
      pluginId: 'live-studio',
      frameAncestors: ["'self'", 'https://obs.local'],
      onUpgrade: (upgradeCtx) => {
        seenWsCookie = upgradeCtx.request.headers.cookie
        overlayWss.handleUpgrade(
          upgradeCtx.request as never,
          upgradeCtx.socket as never,
          Buffer.from(upgradeCtx.head),
          (ws) => {
            ws.send('overlay-ready')
          },
        )
      },
    })

    // HTTP call carrying admin cookie + Authorization must have both stripped while preserving non-admin headers.
    const overlayRes = await fetch(`${harness.baseUrl}/overlay/view`, {
      headers: {
        Cookie: `${cookiePair}; theme=dark`,
        Authorization: `Bearer ${TEST_SECRET_VALUE}`,
        'X-Overlay-Token': 'obs-readonly-123',
      },
    })
    expect(overlayRes.status).toBe(200)
    expect(seenCookieHeader).toBe('theme=dark')
    expect(seenCookieHeader).not.toContain(WEBUI_SESSION_COOKIE_NAME)
    expect(seenAuthHeader).toBeNull()
    expect(seenOverlayToken).toBe('obs-readonly-123')
    expect(overlayRes.headers.get('content-security-policy')).toContain('frame-ancestors')

    // Public WS upgrade also strips elysia_session and is closed immediately when plugin unloads.
    const wsUrl = `${harness.baseUrl.replace('http://', 'ws://')}/overlay/stream`
    const publicWs = new WebSocket(wsUrl, {
      headers: { Cookie: `${cookiePair}; pref=1`, Authorization: `Bearer ${TEST_SECRET_VALUE}` },
    })
    const firstMessage = await new Promise<string>((resolve, reject) => {
      publicWs.once('message', (payload) => resolve(payload.toString('utf8')))
      publicWs.once('error', reject)
    })
    expect(firstMessage).toBe('overlay-ready')
    expect(seenWsCookie).toBe('pref=1')

    const closedPromise = new Promise<void>((resolve) => {
      publicWs.once('close', () => resolve())
    })
    disposeOverlay()
    await closedPromise
    overlayWss.close()

    const afterDisposeRes = await fetch(`${harness.baseUrl}/overlay/view`)
    expect(afterDisposeRes.status).toBe(404)
  })

  it('enforces registerRoute /api/ext/<pluginId> isolation, plugin unload cleanup, and full-egress secret masking', async () => {
    const harness = await createAuthHarness()
    const { cookiePair } = await loginAsCookie(harness.baseUrl, { token: harness.bootstrapToken })

    expect(() => harness.webui.registerRoute('/api/rpc/hijack', new Hono())).toThrowError(
      /\/api\/ext\//,
    )

    const extApp = new Hono()
    extApp.get('/ping', (c) => c.json({ pong: true }))

    const childFiber = harness.kernel.mountRootChild(RootChildGroup.BUSINESS, {
      name: 'demo-ext-plugin',
      inject: ['webui'] as const,
      apply(ctx) {
        ctx.webui.registerRoute('/api/ext/demo-ext', extApp)
      },
    })
    await Promise.resolve(childFiber)

    const unauthExt = await fetch(`${harness.baseUrl}/api/ext/demo-ext/ping`)
    expect(unauthExt.status).toBe(401)

    const authExt = await fetch(`${harness.baseUrl}/api/ext/demo-ext/ping`, {
      headers: { Cookie: cookiePair },
    })
    expect(authExt.status).toBe(200)
    expect(await authExt.json()).toEqual({ pong: true })

    // Unloading the plugin fiber atomically removes its /api/ext/* route.
    await childFiber.dispose()
    const afterUnload = await fetch(`${harness.baseUrl}/api/ext/demo-ext/ping`, {
      headers: { Cookie: cookiePair },
    })
    expect(afterUnload.status).toBe(404)

    // Full-egress secret masking across config.getMasked and error payloads.
    harness.webui.registerRpc({
      namespace: 'security',
      method: 'leakAttempt',
      summary: 'Intentionally embeds registered secret to verify redaction',
      access: RpcAccessLevel.OBSERVER,
      input: z.object({}).strict().prefault({}),
      output: z.object({ note: z.string() }),
      handler: () => ({ note: `leaked=${TEST_SECRET_VALUE}` }),
    })

    const maskedConfigRes = await fetch(`${harness.baseUrl}/api/rpc/config/getMasked`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: harness.baseUrl },
      body: '{}',
    })
    const maskedConfigText = await maskedConfigRes.text()
    expect(maskedConfigRes.status).toBe(200)
    expect(maskedConfigText).not.toContain(TEST_SECRET_VALUE)
    expect(maskedConfigText).toContain('test.apiKey')

    const leakRes = await fetch(`${harness.baseUrl}/api/rpc/security/leakAttempt`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: harness.baseUrl },
      body: '{}',
    })
    const leakText = await leakRes.text()
    expect(leakRes.status).toBe(200)
    expect(leakText).not.toContain(TEST_SECRET_VALUE)
    expect(leakText).toContain('***')
  })

  it('supports browser cookie RPC + /api/ws after token login under default mode="token" and hot-reads L0 auth.mode changes', async () => {
    const harness = await createAuthHarness({ authMode: 'token' })
    await harness.webui.auth.upsertUser('admin', 'StrongPassword#2026', WebuiRole.OWNER)

    // Password login is forbidden while mode === 'token'.
    const pwdRes = await fetch(`${harness.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: harness.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword#2026' }),
    })
    expect(pwdRes.status).toBe(403)

    // Token login issues a valid HttpOnly elysia_session cookie accepted by both RPC and /api/ws.
    const { cookiePair } = await loginAsCookie(harness.baseUrl, { token: TEST_SECRET_VALUE })
    const rpcRes = await fetch(`${harness.baseUrl}/api/rpc/system/health`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: harness.baseUrl },
      body: '{}',
    })
    expect(rpcRes.status).toBe(200)

    const wsUrl = `${harness.baseUrl.replace('http://', 'ws://')}/api/ws`
    const ws = new WebSocket(wsUrl, { headers: { Cookie: cookiePair, Origin: harness.baseUrl } })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    ws.close()

    // L0 hot-read: patching webui.auth.mode to 'cookie' immediately disables stateless Bearer auth.
    const patchRes = await fetch(`${harness.baseUrl}/api/rpc/config/patch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: harness.baseUrl,
      },
      body: JSON.stringify({
        expectedRev: 1,
        summary: 'Switch webui.auth.mode to cookie (L0 hot read)',
        edits: [{ path: ['webui', 'auth', 'mode'], value: 'cookie' }],
      }),
    })
    expect(patchRes.status).toBe(200)
    expect(harness.webui.auth.getAuthMode()).toBe('cookie')

    const bearerAfterL0 = await fetch(`${harness.baseUrl}/api/manifest`, {
      headers: { Authorization: `Bearer ${TEST_SECRET_VALUE}` },
    })
    expect(bearerAfterL0.status).toBe(401)
  })
})
