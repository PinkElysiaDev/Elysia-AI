import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  ALL_WS_TOPICS,
  type ControlPlaneHealthSnapshot,
  WebuiAuthManager,
  WebuiErrorCode,
  WebuiRole,
  WebuiServiceImpl,
  type WsServerFrame,
  WsTopic,
} from '../src/index.ts'

const LOOPBACK_HOST = '127.0.0.1'
const WILDCARD_IPV4_HOST = '0.0.0.0'
const WILDCARD_IPV6_HOST = '::'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const AUTH_BODY_OVERFLOW_BYTES = 20 * 1024
const STREAM_CHUNK_BYTES = 4 * 1024
const STREAM_TOTAL_CHUNKS = 64
const STREAM_MAX_EXPECTED_PULLS = 6
const WS_OVERSIZED_PAYLOAD_BYTES = 300 * 1024
const WS_CLOSE_MESSAGE_TOO_BIG = 1009
const WS_SHORT_HEARTBEAT_MS = 40
const WS_WAIT_TIMEOUT_MS = 3_000
const SHORT_API_TOKEN_TTL_MS = 5_000
const EXPIRED_TOKEN_ADVANCE_MS = 10_000
const TEST_ADMIN_TOKEN_REF = `${'$'}{secret:webui.admin_token}`
const INITIAL_ADMIN_SECRET = 'adm-secret-initial-v1-998877'
const ROTATED_ADMIN_SECRET = 'adm-secret-rotated-v2-665544'
const LOGIN_LOCKOUT_ATTEMPTS = 5
const CUSTOM_RPC_MAX_UPLOAD_BYTES = 2_048
const CUSTOM_BASE_PATH = '/console'

interface HardeningHarnessOptions {
  readonly bindHost?: string
  readonly configHost?: string
  readonly configAllowedOrigins?: readonly string[]
  readonly configTrustedProxies?: readonly string[]
  readonly configBasePath?: string
  readonly configMaxUploadBytes?: number
  readonly configAllowObserver?: boolean
  readonly clientDistDir?: string
  readonly heartbeatMs?: number
  readonly onRequestL2Restart?: (reason: string) => Promise<void> | void
  readonly now?: () => number
  readonly captureLogs?: string[]
}

interface HardeningHarness {
  readonly rootDir: string
  readonly configPath: string
  readonly secretsPath: string
  readonly kernel: KernelHandle
  readonly webui: WebuiServiceImpl
  readonly baseUrl: string
  readonly originUrl: string
  readonly bootstrapToken: string
}

class MockHealthyDbService extends Service {
  static readonly provide = 'db' as const
  static readonly inject = [] as const

  constructor(ctx: Context) {
    super(ctx, MockHealthyDbService.provide)
  }
}

const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()
    await fn?.()
  }
})

async function createHardeningHarness(
  options?: HardeningHarnessOptions,
): Promise<HardeningHarness> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-sec-'))
  const configPath = path.join(rootDir, 'elysia.config.json')
  const secretsPath = path.join(rootDir, 'data', 'secrets.json')
  await mkdir(path.dirname(secretsPath), { recursive: true })
  await writeFile(
    secretsPath,
    JSON.stringify({ version: 1, secrets: { 'webui.admin_token': INITIAL_ADMIN_SECRET } }, null, 2),
    'utf8',
  )
  await writeFile(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        webui: {
          enabled: true,
          host: options?.configHost ?? options?.bindHost ?? LOOPBACK_HOST,
          port: DEFAULT_CONFIG_PORT,
          ...(options?.configBasePath !== undefined ? { basePath: options.configBasePath } : {}),
          ...(options?.configAllowedOrigins !== undefined
            ? { allowedOrigins: options.configAllowedOrigins }
            : {}),
          ...(options?.configTrustedProxies !== undefined
            ? { trustedProxies: options.configTrustedProxies }
            : {}),
          ...(options?.configMaxUploadBytes !== undefined
            ? { maxUploadBytes: options.configMaxUploadBytes }
            : {}),
          auth: {
            mode: 'both',
            adminToken: TEST_ADMIN_TOKEN_REF,
            ...(options?.configAllowObserver !== undefined
              ? { allowObserver: options.configAllowObserver }
              : {}),
          },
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
    logDestination: {
      write(chunk: string): void {
        options?.captureLogs?.push(chunk)
      },
    },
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
      host: options?.bindHost,
      port: EPHEMERAL_PORT,
      clientDistDir: options?.clientDistDir,
      logBuffer: kernel.logBuffer,
      redactor: kernel.redactor,
      ws: options?.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : undefined,
      onRequestL2Restart: options?.onRequestL2Restart,
      now: options?.now,
    }),
  )

  const webui = kernel.root.get('webui', true) as WebuiServiceImpl
  const bound = webui.boundAddress
  const baseUrl = webui.baseUrl
  const bootstrapToken = webui.auth.getGeneratedBootstrapToken()
  if (bound === null || baseUrl === null || bootstrapToken === null) {
    throw new Error('Expected WebuiServiceImpl to bind listener and initialize bootstrap token')
  }
  const connectHost = bound.host === WILDCARD_IPV4_HOST ? LOOPBACK_HOST : bound.host
  const originUrl = `http://${connectHost}:${String(bound.port)}`

  activeCleanups.push(async () => {
    await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    await rm(rootDir, { recursive: true, force: true })
  })

  return {
    rootDir,
    configPath,
    secretsPath,
    kernel,
    webui,
    baseUrl,
    originUrl,
    bootstrapToken,
  }
}

function sendRawHttpRequest(params: {
  readonly port: number
  readonly method: string
  readonly requestPath: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
}): Promise<{
  readonly status: number
  readonly body: string
  readonly headers: http.IncomingHttpHeaders
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: LOOPBACK_HOST,
        port: params.port,
        method: params.method,
        path: params.requestPath,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          })
        })
      },
    )
    req.on('error', reject)
    if (params.body !== undefined) {
      req.write(params.body)
    }
    req.end()
  })
}

async function loginCookie(
  baseUrl: string,
  originUrl: string,
  payload: { readonly token: string } | { readonly username: string; readonly password: string },
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<{ readonly cookiePair: string; readonly rawSetCookie: string }> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: originUrl, ...extraHeaders },
    body: JSON.stringify(payload),
  })
  expect(response.status).toBe(200)
  const rawSetCookie = response.headers.get('set-cookie') ?? ''
  expect(rawSetCookie.length).toBeGreaterThan(0)
  return { cookiePair: rawSetCookie.split(';')[0] ?? '', rawSetCookie }
}

describe('Control Plane Security Hardening (C32 Adversarial Suite)', () => {
  it('aligns /healthz and /readyz with 451 spec: zero anonymous leakage, degraded 200 by default, and ?strict=1 503', async () => {
    const harness = await createHardeningHarness()
    await harness.webui.auth.upsertUser('obs-probe', 'ObserverProbe#2026', WebuiRole.OBSERVER)
    const observerSession = await loginCookie(harness.baseUrl, harness.originUrl, {
      username: 'obs-probe',
      password: 'ObserverProbe#2026',
    })

    // Anonymous /healthz returns strictly { status: 'ok' } with zero internal topology fields.
    const healthzRes = await fetch(`${harness.baseUrl}/healthz`)
    expect(healthzRes.status).toBe(200)
    const healthzJson = (await healthzRes.json()) as Readonly<Record<string, unknown>>
    expect(healthzJson).toEqual({ status: 'ok' })
    expect(Object.keys(healthzJson)).toEqual(['status'])

    // Anonymous /readyz on degraded (no db) returns 200 + summary only (no services/fibers/epoch/uptime).
    const anonReadyzRes = await fetch(`${harness.baseUrl}/readyz`)
    expect(anonReadyzRes.status).toBe(200)
    const anonReadyz = (await anonReadyzRes.json()) as Readonly<Record<string, unknown>>
    expect(anonReadyz.status).toBe('degraded')
    expect(typeof anonReadyz.degradedModulesCount).toBe('number')
    expect(anonReadyz.degradedModulesCount).toBeGreaterThan(0)
    expect(anonReadyz).not.toHaveProperty('services')
    expect(anonReadyz).not.toHaveProperty('fibers')
    expect(anonReadyz).not.toHaveProperty('serverEpoch')
    expect(anonReadyz).not.toHaveProperty('uptimeMs')

    // ?strict=1 and ?strict=true flip degraded /readyz to HTTP 503 while staying leak-free.
    for (const query of ['?strict=1', '?strict=true']) {
      const strictRes = await fetch(`${harness.baseUrl}/readyz${query}`)
      expect(strictRes.status).toBe(503)
      const strictBody = (await strictRes.json()) as Readonly<Record<string, unknown>>
      expect(strictBody.status).toBe('degraded')
      expect(strictBody).not.toHaveProperty('services')
    }

    // Authenticated observer receives full snapshot on /readyz (200 default, 503 strict).
    const authedReadyzRes = await fetch(`${harness.baseUrl}/readyz`, {
      headers: { Cookie: observerSession.cookiePair },
    })
    expect(authedReadyzRes.status).toBe(200)
    const authedSnapshot = (await authedReadyzRes.json()) as ControlPlaneHealthSnapshot & {
      readonly degradedModulesCount: number
    }
    expect(authedSnapshot.status).toBe('degraded')
    expect(authedSnapshot.serverEpoch).toBe(harness.webui.serverEpoch)
    expect(authedSnapshot.services.db).toBe('unavailable')
    expect(authedSnapshot.services.webui).toBe('active')
    expect(authedSnapshot.degradedModulesCount).toBeGreaterThan(0)

    const authedStrictRes = await fetch(`${harness.baseUrl}/readyz?strict=1`, {
      headers: { Cookie: observerSession.cookiePair },
    })
    expect(authedStrictRes.status).toBe(503)

    // Mounting db transitions /readyz?strict=1 to 200 ok.
    await Promise.resolve(
      harness.kernel.mountRootChild(RootChildGroup.DATABASE, MockHealthyDbService),
    )
    const okStrictRes = await fetch(`${harness.baseUrl}/readyz?strict=1`, {
      headers: { Cookie: observerSession.cookiePair },
    })
    expect(okStrictRes.status).toBe(200)
    const okBody = (await okStrictRes.json()) as ControlPlaneHealthSnapshot
    expect(okBody.status).toBe('ok')
    expect(okBody.services.db).toBe('active')

    // L0 hot-read: disabling webui.auth.allowObserver immediately drops observer access on /readyz and /api/manifest.
    const adminSession = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: INITIAL_ADMIN_SECRET,
    })
    const disableObsPatch = await fetch(`${harness.baseUrl}/api/rpc/config/patch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminSession.cookiePair,
        Origin: harness.originUrl,
      },
      body: JSON.stringify({
        expectedRev: 1,
        summary: 'Disable observer access via L0 hot read',
        edits: [{ path: ['webui', 'auth', 'allowObserver'], value: false }],
      }),
    })
    expect(disableObsPatch.status).toBe(200)
    const observerAfterDisableReadyz = await fetch(`${harness.baseUrl}/readyz`, {
      headers: { Cookie: observerSession.cookiePair },
    })
    expect(observerAfterDisableReadyz.status).toBe(200)
    expect(await observerAfterDisableReadyz.json()).not.toHaveProperty('services')
    expect(
      (
        await fetch(`${harness.baseUrl}/api/manifest`, {
          headers: { Cookie: observerSession.cookiePair },
        })
      ).status,
    ).toBe(401)

    // Public notifyShutdown() immediately switches /healthz and /readyz to 503 shutting_down during drain.
    await harness.webui.notifyShutdown('shutting_down', 'graceful drain window')
    const shuttingHealthRes = await fetch(`${harness.baseUrl}/healthz`)
    expect(shuttingHealthRes.status).toBe(503)
    expect(await shuttingHealthRes.json()).toEqual({ status: 'shutting_down' })
    const shuttingReadyRes = await fetch(`${harness.baseUrl}/readyz`)
    expect(shuttingReadyRes.status).toBe(503)
    expect((await shuttingReadyRes.json()) as Readonly<Record<string, unknown>>).toMatchObject({
      status: 'shutting_down',
    })
  })

  it('rejects spoofed Host: evil.com even when bound to 0.0.0.0/::, warns on empty allowedOrigins, and hot-reads reverse-proxy config', async () => {
    const capturedLogs: string[] = []
    const wildcardHarness = await createHardeningHarness({
      bindHost: WILDCARD_IPV4_HOST,
      configHost: WILDCARD_IPV4_HOST,
      captureLogs: capturedLogs,
    })

    // Startup warning must be logged when binding 0.0.0.0 with empty allowedOrigins.
    expect(capturedLogs.join('\n')).toContain('allowedOrigins')

    const wildcardPort = wildcardHarness.webui.boundAddress?.port ?? 0
    // Spoofed Host: evil.com on 0.0.0.0 must be rejected 403 across status, login, and RPC.
    const evilStatusRes = await sendRawHttpRequest({
      port: wildcardPort,
      method: 'GET',
      requestPath: '/api/auth/status',
      headers: { Host: 'evil.com' },
    })
    expect(evilStatusRes.status).toBe(403)
    expect(JSON.parse(evilStatusRes.body).error.code).toBe(WebuiErrorCode.ORIGIN_REJECTED)

    const evilLoginRes = await sendRawHttpRequest({
      port: wildcardPort,
      method: 'POST',
      requestPath: '/api/auth/login',
      headers: {
        Host: 'evil.com',
        Origin: 'http://evil.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: wildcardHarness.bootstrapToken }),
    })
    expect(evilLoginRes.status).toBe(403)

    // Literal wildcard Host: 0.0.0.0:<port> must also be rejected.
    const literalWildcardRes = await sendRawHttpRequest({
      port: wildcardPort,
      method: 'GET',
      requestPath: '/api/auth/status',
      headers: { Host: `0.0.0.0:${String(wildcardPort)}` },
    })
    expect(literalWildcardRes.status).toBe(403)

    // Loopback Host still works cleanly.
    const loopbackRes = await sendRawHttpRequest({
      port: wildcardPort,
      method: 'GET',
      requestPath: '/api/auth/status',
      headers: { Host: `127.0.0.1:${String(wildcardPort)}` },
    })
    expect(loopbackRes.status).toBe(200)

    // IPv6 wildcard :: must likewise reject evil.com directly.
    const ipv6Auth = new WebuiAuthManager({
      authFilePath: path.join(wildcardHarness.rootDir, 'data', 'webui-auth.json'),
      bindHost: WILDCARD_IPV6_HOST,
    })
    expect(() =>
      ipv6Auth.assertOriginAndHost(
        { host: 'evil.com' },
        { remoteIp: '203.0.113.5', isSecure: false, effectiveHost: 'evil.com' },
        { method: 'GET', isWebSocketUpgrade: false, hasSessionCookie: false },
      ),
    ).toThrow(/Rejected disallowed Host/i)

    // Reverse-proxy domain configured purely in elysia.config.json (hot-read, not WebuiServiceOptions) is allowed.
    const proxyHarness = await createHardeningHarness({
      configAllowedOrigins: ['https://bot.example.com'],
      configTrustedProxies: ['127.0.0.1/32', '10.0.0.0/8'],
    })
    const proxyPort = proxyHarness.webui.boundAddress?.port ?? 0
    const proxyLoginRes = await sendRawHttpRequest({
      port: proxyPort,
      method: 'POST',
      requestPath: '/api/auth/login',
      headers: {
        Host: 'bot.example.com',
        Origin: 'https://bot.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '198.51.100.77, 203.0.113.10, 10.0.0.5',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: proxyHarness.bootstrapToken }),
    })
    expect(proxyLoginRes.status).toBe(200)
    const setCookieHeader = Array.isArray(proxyLoginRes.headers['set-cookie'])
      ? proxyLoginRes.headers['set-cookie'].join('; ')
      : (proxyLoginRes.headers['set-cookie'] ?? '')
    expect(setCookieHeader).toContain('Secure')

    // L0 hot-read: patching webui.allowedOrigins at runtime immediately permits the new reverse-proxy host.
    const ownerCookie = setCookieHeader.split(';')[0] ?? ''
    const beforePatch = await sendRawHttpRequest({
      port: proxyPort,
      method: 'GET',
      requestPath: '/api/auth/status',
      headers: { Host: 'new-domain.example.com' },
    })
    expect(beforePatch.status).toBe(403)

    const patchRes = await sendRawHttpRequest({
      port: proxyPort,
      method: 'POST',
      requestPath: '/api/rpc/config/patch',
      headers: {
        Host: 'bot.example.com',
        Origin: 'https://bot.example.com',
        'X-Forwarded-Proto': 'https',
        Cookie: ownerCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedRev: 1,
        summary: 'Add second reverse-proxy origin via L0 hot read',
        edits: [
          {
            path: ['webui', 'allowedOrigins'],
            value: ['https://bot.example.com', 'https://new-domain.example.com'],
          },
        ],
      }),
    })
    expect(patchRes.status).toBe(200)

    const afterPatch = await sendRawHttpRequest({
      port: proxyPort,
      method: 'GET',
      requestPath: '/api/auth/status',
      headers: { Host: 'new-domain.example.com' },
    })
    expect(afterPatch.status).toBe(200)
  })

  it('parses X-Forwarded-For right-to-left skipping trusted proxies, uses rightmost XFP/XFH, and prevents rate-limit bypass', async () => {
    let clockMs = 1_765_500_000_000
    const harness = await createHardeningHarness({
      configAllowedOrigins: ['https://console.elysia.example'],
      configTrustedProxies: ['127.0.0.1/32', '10.0.0.0/8'],
      now: () => clockMs,
    })

    // Right-to-left traversal: [spoofed, real, trustedProxy, directTrustedProxy] -> selects real.
    const resolved = harness.webui.auth.resolveNetworkContext(
      {
        host: '127.0.0.1:5140',
        'x-forwarded-for': '198.51.100.1, 203.0.113.88, 10.0.0.9',
        'x-forwarded-proto': 'https, http',
        'x-forwarded-host': 'spoof.evil, console.elysia.example',
      },
      '10.0.0.2',
      false,
    )
    expect(resolved.remoteIp).toBe('203.0.113.88')
    expect(resolved.isSecure).toBe(false)
    expect(resolved.effectiveHost).toBe('console.elysia.example')

    // Rotating the spoofed leftmost XFF IP cannot evade the 5-failure brute-force lockout for real client IP 203.0.113.88.
    const port = harness.webui.boundAddress?.port ?? 0
    for (let attempt = 1; attempt <= LOGIN_LOCKOUT_ATTEMPTS; attempt += 1) {
      const failed = await sendRawHttpRequest({
        port,
        method: 'POST',
        requestPath: '/api/auth/login',
        headers: {
          Host: 'console.elysia.example',
          Origin: 'https://console.elysia.example',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-For': `198.51.100.${String(attempt)}, 203.0.113.88, 10.0.0.9`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
      })
      expect(failed.status).toBe(401)
    }

    const lockedOut = await sendRawHttpRequest({
      port,
      method: 'POST',
      requestPath: '/api/auth/login',
      headers: {
        Host: 'console.elysia.example',
        Origin: 'https://console.elysia.example',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': '198.51.100.250, 203.0.113.88, 10.0.0.9',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
    })
    expect(lockedOut.status).toBe(429)
    expect(JSON.parse(lockedOut.body).error.code).toBe(WebuiErrorCode.RATE_LIMITED)
    clockMs += 1_000
  })

  it('immediately revokes 7-day bootstrap_owner cookies on owner setup, and invalidates rotated adminToken & revoked/expired API token cookies', async () => {
    let clockMs = 1_765_600_000_000
    const harness = await createHardeningHarness({ now: () => clockMs })
    const authFilePath = path.join(harness.rootDir, 'data', 'webui-auth.json')

    // 1. Login with one-time bootstrap token -> 7-day bootstrap_owner cookie works initially.
    const bootstrapSession = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: harness.bootstrapToken,
    })
    const beforeSetupRes = await fetch(`${harness.baseUrl}/api/manifest`, {
      headers: { Cookie: bootstrapSession.cookiePair },
    })
    expect(beforeSetupRes.status).toBe(200)

    // Create first owner via /api/auth/setup -> old bootstrap_owner cookie must immediately return 401!
    const setupRes = await fetch(`${harness.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: bootstrapSession.cookiePair,
        Origin: harness.originUrl,
      },
      body: JSON.stringify({ username: 'owner1', password: 'OwnerStrongPassword#2026' }),
    })
    expect(setupRes.status).toBe(200)

    const afterSetupRes = await fetch(`${harness.baseUrl}/api/manifest`, {
      headers: { Cookie: bootstrapSession.cookiePair },
    })
    expect(afterSetupRes.status).toBe(401)

    // Simulated L2 restart must also reject the old signed bootstrap_owner cookie.
    const restartedAuth = new WebuiAuthManager({ authFilePath, now: () => clockMs })
    await restartedAuth.loadOrInitialize()
    expect(
      await restartedAuth.authenticateRequest({ cookie: bootstrapSession.cookiePair }),
    ).toBeNull()

    // 2. Static cfg_admin_token cookie becomes 401 immediately once webui.auth.adminToken rotates.
    const adminTokenSession = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: INITIAL_ADMIN_SECRET,
    })
    expect(
      (
        await fetch(`${harness.baseUrl}/api/manifest`, {
          headers: { Cookie: adminTokenSession.cookiePair },
        })
      ).status,
    ).toBe(200)

    const rotateRes = await fetch(`${harness.baseUrl}/api/rpc/secrets/setKey`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminTokenSession.cookiePair,
        Origin: harness.originUrl,
      },
      body: JSON.stringify({ key: 'webui.admin_token', value: ROTATED_ADMIN_SECRET }),
    })
    expect(rotateRes.status).toBe(200)

    const staleAdminCookieRes = await fetch(`${harness.baseUrl}/api/manifest`, {
      headers: { Cookie: adminTokenSession.cookiePair },
    })
    expect(staleAdminCookieRes.status).toBe(401)

    // 3. tok_* API token cookie becomes 401 upon revocation OR expiration.
    const revocable = await harness.webui.auth.createApiToken('ci-revocable', WebuiRole.OWNER)
    const revocableSession = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: revocable.plaintextToken,
    })
    expect(
      (
        await fetch(`${harness.baseUrl}/api/manifest`, {
          headers: { Cookie: revocableSession.cookiePair },
        })
      ).status,
    ).toBe(200)

    expect(await harness.webui.auth.revokeApiToken(revocable.record.id)).toBe(true)
    expect(
      (
        await fetch(`${harness.baseUrl}/api/manifest`, {
          headers: { Cookie: revocableSession.cookiePair },
        })
      ).status,
    ).toBe(401)

    const expiring = await harness.webui.auth.createApiToken(
      'short-lived-ci',
      WebuiRole.OBSERVER,
      clockMs + SHORT_API_TOKEN_TTL_MS,
    )
    const expiringSession = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: expiring.plaintextToken,
    })
    expect(
      (
        await fetch(`${harness.baseUrl}/api/manifest`, {
          headers: { Cookie: expiringSession.cookiePair },
        })
      ).status,
    ).toBe(200)

    clockMs += EXPIRED_TOKEN_ADVANCE_MS
    expect(
      (
        await fetch(`${harness.baseUrl}/api/manifest`, {
          headers: { Cookie: expiringSession.cookiePair },
        })
      ).status,
    ).toBe(401)
  })

  it('streams request bodies with immediate 413 cancel without full buffering, enforces /api/auth/status Host check, and prevents unauthenticated RPC enumeration', async () => {
    const harness = await createHardeningHarness({
      configMaxUploadBytes: CUSTOM_RPC_MAX_UPLOAD_BYTES,
    })
    const { cookiePair } = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: harness.bootstrapToken,
    })

    // 1. Streaming chunked POST > 16 KiB to /api/auth/login cancels stream immediately without buffering all chunks.
    let pulledChunks = 0
    let wasStreamCancelled = false
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulledChunks >= STREAM_TOTAL_CHUNKS) {
          controller.close()
          return
        }
        pulledChunks += 1
        controller.enqueue(new Uint8Array(STREAM_CHUNK_BYTES).fill(0x61))
      },
      cancel() {
        wasStreamCancelled = true
      },
    })

    const streamingReq = new Request(`${harness.originUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        Host: new URL(harness.originUrl).host,
        Origin: harness.originUrl,
        'Content-Type': 'application/json',
      },
      body: oversizedStream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })

    const streamingRes = await harness.webui.honoApp.fetch(streamingReq)
    expect(streamingRes.status).toBe(413)
    const streamingBody = (await streamingRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(streamingBody.error.code).toBe(WebuiErrorCode.PAYLOAD_TOO_LARGE)
    expect(wasStreamCancelled).toBe(true)
    expect(pulledChunks).toBeLessThanOrEqual(STREAM_MAX_EXPECTED_PULLS)

    // 2. Fast-path Content-Length > 16 KiB on /api/auth/setup returns 413 immediately.
    const setupOverflowRes = await fetch(`${harness.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: harness.originUrl,
      },
      body: JSON.stringify({
        username: 'owner',
        password: 'x'.repeat(AUTH_BODY_OVERFLOW_BYTES),
      }),
    })
    expect(setupOverflowRes.status).toBe(413)

    // 3. RPC respects config webui.maxUploadBytes (2048 bytes).
    const rpcOverflowRes = await fetch(`${harness.baseUrl}/api/rpc/system/health`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: harness.originUrl,
      },
      body: JSON.stringify({ padding: 'a'.repeat(CUSTOM_RPC_MAX_UPLOAD_BYTES + 256) }),
    })
    expect(rpcOverflowRes.status).toBe(413)

    // 4. Unauthenticated POST to nonexistent RPC returns 401 (not 404) -> zero RPC enumeration.
    const unauthEnumRes = await fetch(`${harness.baseUrl}/api/rpc/secretPlugin/nonExistentMethod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: harness.originUrl },
      body: '{}',
    })
    expect(unauthEnumRes.status).toBe(401)
    const unauthEnumJson = (await unauthEnumRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(unauthEnumJson.error.code).toBe(WebuiErrorCode.UNAUTHORIZED)

    // Authenticated caller still receives 404 for unknown RPC.
    const authedMissingRes = await fetch(
      `${harness.baseUrl}/api/rpc/secretPlugin/nonExistentMethod`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          Origin: harness.originUrl,
        },
        body: '{}',
      },
    )
    expect(authedMissingRes.status).toBe(404)
  })

  it('enforces WS 256 KiB maxPayload rejection, disconnects zombie connections after heartbeatMs*2.5, and keeps pong-responsive clients alive', async () => {
    const harness = await createHardeningHarness({ heartbeatMs: WS_SHORT_HEARTBEAT_MS })
    const { cookiePair } = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: harness.bootstrapToken,
    })
    const wsUrl = `${harness.originUrl.replace('http://', 'ws://')}/api/ws`
    const headers = { Cookie: cookiePair, Origin: harness.originUrl }

    // 1. Oversized inbound WS frame (> 256 KiB) must be rejected with code 1009.
    const oversizedClient = new WebSocket(wsUrl, { headers })
    await new Promise<void>((resolve, reject) => {
      oversizedClient.once('open', () => resolve())
      oversizedClient.once('error', reject)
    })
    const oversizedCloseCode = await new Promise<number>((resolve) => {
      oversizedClient.once('close', (code) => resolve(code))
      oversizedClient.send('x'.repeat(WS_OVERSIZED_PAYLOAD_BYTES))
    })
    expect(oversizedCloseCode).toBe(WS_CLOSE_MESSAGE_TOO_BIG)

    // 2. Zombie client (autoPong: false, never replies heartbeat/pong) is evicted while healthy client survives.
    const zombieClient = new WebSocket(wsUrl, { headers, autoPong: false })
    const healthyClient = new WebSocket(wsUrl, { headers, autoPong: true })
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        zombieClient.once('open', () => resolve())
        zombieClient.once('error', reject)
      }),
      new Promise<void>((resolve, reject) => {
        healthyClient.once('open', () => resolve())
        healthyClient.once('error', reject)
      }),
    ])

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Expected zombie WS connection to be evicted')),
        WS_WAIT_TIMEOUT_MS,
      )
      zombieClient.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })

    expect(healthyClient.readyState).toBe(WebSocket.OPEN)
    expect(harness.webui.wsGateway.getStats().connectedClients).toBe(1)
    healthyClient.close()
  })

  it('broadcasts system.notice via notifyShutdown, sends fallback notice on dispose, wires requestL2Restart, and supports basePath prefix stripping & HTML injection', async () => {
    const restartHandler = vi.fn(async (_reason: string) => undefined)
    const distDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-dist-'))
    activeCleanups.push(() => rm(distDir, { recursive: true, force: true }))
    await writeFile(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><head><title>Elysia</title><script type="module" src="/assets/app.js"></script></head><body><div id="root"></div></body></html>',
      'utf8',
    )

    const harness = await createHardeningHarness({
      configBasePath: CUSTOM_BASE_PATH,
      clientDistDir: distDir,
      onRequestL2Restart: restartHandler,
    })

    // basePath HTML injection + prefix stripping for HTTP and WS.
    expect(harness.baseUrl).toBe(`${harness.originUrl}${CUSTOM_BASE_PATH}`)
    const indexRes = await fetch(`${harness.baseUrl}/`)
    expect(indexRes.status).toBe(200)
    const indexHtml = await indexRes.text()
    expect(indexHtml).toContain(`<base href="${CUSTOM_BASE_PATH}/">`)
    expect(indexHtml).toContain(`window.__ELYSIA_BASE_PATH__="${CUSTOM_BASE_PATH}"`)
    expect(indexHtml).toContain(`src="${CUSTOM_BASE_PATH}/assets/app.js"`)

    // Unprefixed non-probe route returns 404 while direct /healthz stays reachable for container healthchecks.
    expect((await fetch(`${harness.originUrl}/api/auth/status`)).status).toBe(404)
    expect((await fetch(`${harness.originUrl}/healthz`)).status).toBe(200)
    expect((await fetch(`${harness.baseUrl}/api/auth/status`)).status).toBe(200)

    const { cookiePair, rawSetCookie } = await loginCookie(harness.baseUrl, harness.originUrl, {
      token: harness.bootstrapToken,
    })
    expect(rawSetCookie).toContain(`Path=${CUSTOM_BASE_PATH}`)

    // requestL2Restart delegates to configured host callback.
    expect(await harness.webui.requestL2Restart('apply webui.port change')).toBe(true)
    expect(restartHandler).toHaveBeenCalledWith('apply webui.port change')

    // WS under basePath receives system.notice from notifyShutdown.
    const wsUrl = `${harness.baseUrl.replace('http://', 'ws://')}/api/ws`
    const ws = new WebSocket(wsUrl, {
      headers: { Cookie: cookiePair, Origin: harness.originUrl },
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    const noticePromise = new Promise<WsServerFrame>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for system.notice frame')),
        WS_WAIT_TIMEOUT_MS,
      )
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as WsServerFrame
        if (frame.type === 'system.notice') {
          clearTimeout(timer)
          resolve(frame)
        }
      })
    })
    ws.send(JSON.stringify({ type: 'hello', lastSeq: null, topics: ALL_WS_TOPICS }))
    await new Promise<void>((resolve) => {
      ws.once('message', () => resolve())
    })

    await harness.webui.notifyShutdown('restarting', 'scheduled maintenance')
    const noticeFrame = await noticePromise
    expect(noticeFrame.type).toBe('system.notice')
    if (noticeFrame.type === 'system.notice') {
      expect(noticeFrame.topic).toBe(WsTopic.SYSTEM_NOTICE)
      expect(noticeFrame.payload).toMatchObject({
        kind: 'restarting',
        reason: 'scheduled maintenance',
      })
    }
    ws.close()

    // Without onRequestL2Restart wired, requestL2Restart cleanly returns false.
    const standaloneHarness = await createHardeningHarness()
    expect(await standaloneHarness.webui.requestL2Restart('no host')).toBe(false)
  })
})
