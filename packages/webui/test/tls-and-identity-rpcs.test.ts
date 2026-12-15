/**
 * Integration tests covering WebUI direct HTTPS TLS (`webui.tls`), `PublicAppWsUpgradeContext.remoteAddress`,
 * `identity/*` rebind failure RPCs, consolidated RPC error codes (`WEBUI_NOT_FOUND`), and `deleteChannelRule`
 * scopeId validation.
 */

import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  KernelErrorCode,
  LoaderServiceImpl,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  type IdentityListRebindFailuresOutput,
  type IdentityRetryRebindFailuresOutput,
  type RpcManifest,
  WebuiErrorCode,
  WebuiRole,
  WebuiServiceImpl,
} from '../src/index.ts'

const LOOPBACK_HOST = '127.0.0.1'
const EPHEMERAL_PORT = 0
const OWNER_USER = 'tls-owner'
const OWNER_PASS = 'TlsOwnerPass#2026'
const OBSERVER_USER = 'tls-observer'
const OBSERVER_PASS = 'TlsObserverPass#2026'
const SILENT_LOG_DESTINATION = { write(): void {} }

// --- Minimal zero-dependency DER X.509 v3 self-signed certificate generator for 127.0.0.1 ---
function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let remaining = length
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derOid(bytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes))
}

function derInteger(bytes: readonly number[]): Buffer {
  const buf = Buffer.from(bytes)
  const needsZeroPad = (buf[0] ?? 0) >= 0x80
  return derTag(0x02, needsZeroPad ? Buffer.concat([Buffer.from([0x00]), buf]) : buf)
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]))
}

function derUtcTime(date: Date): Buffer {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const yy = pad(date.getUTCFullYear() % 100)
  const mm = pad(date.getUTCMonth() + 1)
  const dd = pad(date.getUTCDate())
  const hh = pad(date.getUTCHours())
  const mi = pad(date.getUTCMinutes())
  const ss = pad(date.getUTCSeconds())
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'))
}

function generateSelfSignedLoopbackCert(): { readonly certPem: string; readonly keyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  // ecdsa-with-SHA256 OID: 1.2.840.10045.4.3.2
  const sigAlg = derSequence([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])])
  // CN=127.0.0.1 (OID 2.5.4.3)
  const commonName = derSequence([
    derSet([derSequence([derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from('127.0.0.1'))])]),
  ])
  const now = new Date()
  const notBefore = new Date(now.getTime() - 60_000)
  const notAfter = new Date(now.getTime() + 86_400_000)
  const validity = derSequence([derUtcTime(notBefore), derUtcTime(notAfter)])

  // SubjectAltName extension (OID 2.5.29.17) containing IP 127.0.0.1 (iPAddress [7] = 0x87)
  const sanValue = derSequence([derTag(0x87, Buffer.from([127, 0, 0, 1]))])
  const sanExt = derSequence([derOid([0x55, 0x1d, 0x11]), derTag(0x04, sanValue)])
  const extensions = derTag(0xa3, derSequence([sanExt]))

  const tbsCertificate = derSequence([
    derTag(0xa0, derInteger([0x02])), // v3
    derInteger([0x01, 0x02, 0x03, 0x04]),
    sigAlg,
    commonName,
    validity,
    commonName,
    spkiDer,
    extensions,
  ])

  const signature = sign('sha256', tbsCertificate, privateKey)
  const certDer = derSequence([tbsCertificate, sigAlg, derBitString(signature)])
  const base64Lines =
    certDer
      .toString('base64')
      .match(/.{1,64}/g)
      ?.join('\n') ?? ''
  const certPem = `-----BEGIN CERTIFICATE-----\n${base64Lines}\n-----END CERTIFICATE-----\n`
  return { certPem, keyPem }
}

function httpsJsonRequest(
  url: string,
  options: {
    readonly method: 'GET' | 'POST'
    readonly ca: string
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: string
  },
): Promise<{
  readonly status: number
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly json: Readonly<Record<string, unknown>>
}> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: options.method,
        ca: options.ca,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {},
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

class MockIdentityRebindService extends Service {
  static readonly provide = 'identity' as const
  static readonly inject = [] as const

  private readonly pending = [
    {
      id: 'rebind-1',
      listenerName: 'plugin-memory',
      errorMessage: 'transient lock',
      fromPlatform: 'onebot',
      toPlatform: 'discord',
      mergedPairs: [{ fromUserId: 'u_old', toUserId: 'u_new', platformUid: 'qq-1' }],
      retryCount: 1,
      createdAt: 1000,
      updatedAt: 2000,
    },
  ]

  constructor(ctx: Context) {
    super(ctx, MockIdentityRebindService.provide)
  }

  async listPendingRebindFailures() {
    return this.pending
  }

  async retryPendingRebinds(options?: { readonly failureId?: string }) {
    const targetIds =
      options?.failureId !== undefined ? [options.failureId] : this.pending.map((item) => item.id)
    return {
      attemptedCount: targetIds.length,
      resolvedIds: targetIds,
      skippedMissingListenerIds: [],
      remainingFailures: [],
    }
  }
}

class MockAgentNotFoundService extends Service {
  static readonly provide = 'agent' as const
  static readonly inject = [] as const

  readonly memory = {
    list: async () => [],
    get: async () => null,
    upsert: async () => {
      throw new Error('unused')
    },
  }

  constructor(ctx: Context) {
    super(ctx, MockAgentNotFoundService.provide)
  }

  async getThread() {
    return null
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    await cleanup?.().catch(() => undefined)
  }
})

async function createMinimalConfigDir(extraWebui?: Readonly<Record<string, unknown>>): Promise<{
  readonly rootDir: string
  readonly configPath: string
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-tls-'))
  cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const configPath = path.join(rootDir, 'elysia.config.json')
  await writeFile(
    configPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        database: { dialect: 'sqlite', url: 'file:./data/test.db' },
        webui: {
          enabled: true,
          host: LOOPBACK_HOST,
          port: 5140,
          auth: { mode: 'both' },
          ...(extraWebui ?? {}),
        },
        entries: [],
      },
      null,
      2,
    ),
    'utf8',
  )
  return { rootDir, configPath }
}

describe('WebUI direct HTTPS TLS, remoteAddress WS upgrade, identity/* RPCs, and error codes', () => {
  it('binds a real Node HTTPS server when webui.tls is configured and sets Secure session cookies', async () => {
    const { certPem, keyPem } = generateSelfSignedLoopbackCert()
    const { rootDir, configPath } = await createMinimalConfigDir({
      tls: { certPath: './tls/cert.pem', keyPath: './tls/key.pem' },
    })
    const tlsDir = path.join(rootDir, 'tls')
    await import('node:fs/promises').then((fs) => fs.mkdir(tlsDir, { recursive: true }))
    await writeFile(path.join(tlsDir, 'cert.pem'), certPem, 'utf8')
    await writeFile(path.join(tlsDir, 'key.pem'), keyPem, 'utf8')

    const kernel = createKernel({
      rootDir,
      configPath,
      logLevel: LogLevel.ERROR,
      logDestination: SILENT_LOG_DESTINATION,
    })
    cleanups.push(async () => {
      if (!kernel.isShuttingDown()) {
        await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
      }
    })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      redactor: kernel.redactor,
    })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, { rootDir })

    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
      rootDir,
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
    })
    const webui = kernel.root.webui as WebuiServiceImpl
    expect(webui.baseUrl?.startsWith('https://127.0.0.1:')).toBe(true)
    const baseUrl = webui.baseUrl ?? ''

    const health = await httpsJsonRequest(`${baseUrl}/healthz`, {
      method: 'GET',
      ca: certPem,
    })
    expect(health.status).toBe(200)
    expect(health.json.status).toBeDefined()

    await webui.auth.upsertUser(OWNER_USER, OWNER_PASS, WebuiRole.OWNER)
    const login = await httpsJsonRequest(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      ca: certPem,
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ username: OWNER_USER, password: OWNER_PASS }),
    })
    expect(login.status).toBe(200)
    const setCookieHeader = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].join('; ')
      : String(login.headers['set-cookie'] ?? '')
    expect(setCookieHeader).toContain('Secure')
  })

  it('forwards peer remoteAddress in PublicAppWsUpgradeContext, enforces identity/* RBAC, and returns WEBUI_NOT_FOUND', async () => {
    const { rootDir, configPath } = await createMinimalConfigDir()
    const kernel = createKernel({
      rootDir,
      configPath,
      logLevel: LogLevel.ERROR,
      logDestination: SILENT_LOG_DESTINATION,
    })
    cleanups.push(async () => {
      if (!kernel.isShuttingDown()) {
        await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
      }
    })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      redactor: kernel.redactor,
    })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, { rootDir })

    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
      rootDir,
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
    })
    const webui = kernel.root.webui as WebuiServiceImpl
    const baseUrl = webui.baseUrl ?? ''
    await webui.auth.upsertUser(OWNER_USER, OWNER_PASS, WebuiRole.OWNER)
    await webui.auth.upsertUser(OBSERVER_USER, OBSERVER_PASS, WebuiRole.OBSERVER)

    const loginCookie = async (username: string, password: string): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ username, password }),
      })
      return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    }
    const ownerCookie = await loginCookie(OWNER_USER, OWNER_PASS)
    const observerCookie = await loginCookie(OBSERVER_USER, OBSERVER_PASS)

    // 1. PublicAppWsUpgradeContext receives peer remoteAddress for multi-client rate limiting (R6-N7).
    let observedRemoteAddress: string | undefined
    const wss = new WebSocketServer({ noServer: true })
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve())
        }),
    )
    const probeApp = new Hono()
    probeApp.get('/', (c) => c.text('ok'))
    webui.registerPublicApp('/public/live2d-probe', probeApp, {
      pluginId: 'live2d-probe',
      onUpgrade(upgradeCtx) {
        observedRemoteAddress = upgradeCtx.remoteAddress
        wss.handleUpgrade(
          upgradeCtx.request as never,
          upgradeCtx.socket as never,
          Buffer.from(upgradeCtx.head),
          (ws) => {
            ws.send('ok')
            ws.close()
          },
        )
      },
    })
    const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/public/live2d-probe/ws`)
    await new Promise<void>((resolve, reject) => {
      ws.once('message', () => resolve())
      ws.once('error', reject)
    })
    expect(observedRemoteAddress).toMatch(/127\.0\.0\.1|::1/)

    // 2. Removed legacy RPCs return 404 WEBUI_RPC_METHOD_NOT_FOUND.
    for (const removedRpc of [
      'explorer/sessions',
      'diagnostics/fibers',
      'agent/getEvents',
      'system/manifest',
    ]) {
      const res = await fetch(`${baseUrl}/api/rpc/${removedRpc}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: baseUrl },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(404)
      const json = (await res.json()) as { readonly error: { readonly code: string } }
      expect(json.error.code).toBe(WebuiErrorCode.RPC_METHOD_NOT_FOUND)
    }

    // 3. Manifest exposes identity/* with available=false before identity mounts; RPC returns 503.
    const manifestBefore = (await (
      await fetch(`${baseUrl}/api/manifest`, { headers: { Cookie: ownerCookie } })
    ).json()) as RpcManifest
    const listEntryBefore = manifestBefore.methods.find(
      (entry) => entry.namespace === 'identity' && entry.method === 'listRebindFailures',
    )
    expect(listEntryBefore?.available).toBe(false)
    expect(listEntryBefore?.missingServices).toEqual(['identity'])

    const identityOfflineRes = await fetch(`${baseUrl}/api/rpc/identity/listRebindFailures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: baseUrl },
      body: JSON.stringify({}),
    })
    expect(identityOfflineRes.status).toBe(503)
    const identityOfflineJson = (await identityOfflineRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(identityOfflineJson.error.code).toBe(KernelErrorCode.SERVICE_UNAVAILABLE)

    // 4. Mount identity service -> observer gets 403, owner gets typed list & retry responses.
    await kernel.mountRootChild(RootChildGroup.BUSINESS, MockIdentityRebindService)

    const observerForbidden = await fetch(`${baseUrl}/api/rpc/identity/listRebindFailures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: observerCookie, Origin: baseUrl },
      body: JSON.stringify({}),
    })
    expect(observerForbidden.status).toBe(403)

    const listOk = (await (
      await fetch(`${baseUrl}/api/rpc/identity/listRebindFailures`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: baseUrl },
        body: JSON.stringify({}),
      })
    ).json()) as { readonly ok: true; readonly result: IdentityListRebindFailuresOutput }
    expect(listOk.ok).toBe(true)
    expect(listOk.result.items).toHaveLength(1)
    expect(listOk.result.items[0]?.listenerName).toBe('plugin-memory')

    const retryOk = (await (
      await fetch(`${baseUrl}/api/rpc/identity/retryRebindFailures`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: baseUrl },
        body: JSON.stringify({ failureId: 'rebind-1' }),
      })
    ).json()) as { readonly ok: true; readonly result: IdentityRetryRebindFailuresOutput }
    expect(retryOk.ok).toBe(true)
    expect(retryOk.result.resolvedIds).toEqual(['rebind-1'])

    // 5. filters/deleteChannelRule validates scopeId format via superRefine (400 on malformed channel scopeId).
    const badScopeRes = await fetch(`${baseUrl}/api/rpc/filters/deleteChannelRule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: baseUrl },
      body: JSON.stringify({ scopeType: 'channel', scopeId: 'missing-colon', pluginId: 'demo' }),
    })
    expect(badScopeRes.status).toBe(400)
    const badScopeJson = (await badScopeRes.json()) as { readonly error: { readonly code: string } }
    expect(badScopeJson.error.code).toBe(WebuiErrorCode.RPC_INVALID_INPUT)

    // 6. agent/getThread and agent/updateMemory 404 return WEBUI_NOT_FOUND (never WEBUI_RPC_METHOD_NOT_FOUND).
    await kernel.mountRootChild(RootChildGroup.BUSINESS, MockAgentNotFoundService)
    const missingThreadRes = await fetch(`${baseUrl}/api/rpc/agent/getThread`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: baseUrl },
      body: JSON.stringify({ sessionId: 'does-not-exist' }),
    })
    expect(missingThreadRes.status).toBe(404)
    const missingThreadJson = (await missingThreadRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(missingThreadJson.error.code).toBe(WebuiErrorCode.NOT_FOUND)

    const missingMemRes = await fetch(`${baseUrl}/api/rpc/agent/updateMemory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, Origin: baseUrl },
      body: JSON.stringify({ id: 'mem-missing', title: 'Updated' }),
    })
    expect(missingMemRes.status).toBe(404)
    const missingMemJson = (await missingMemRes.json()) as {
      readonly error: { readonly code: string }
    }
    expect(missingMemJson.error.code).toBe(WebuiErrorCode.NOT_FOUND)
  })
})
