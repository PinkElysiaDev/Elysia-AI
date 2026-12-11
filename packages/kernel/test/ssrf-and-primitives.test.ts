import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeExponentialBackoffMs,
  createOtelBridge,
  createOtlpOtelBridge,
  ElysiaError,
  fetchWithPinnedSsrfGuard,
  generateUuidV7,
  generateW3cSpanId,
  generateW3cTraceId,
  isBlockedHostname,
  isPrivateOrReservedIp,
  isTimingSafeStringEqual,
  isValidW3cSpanId,
  isValidW3cTraceId,
  OtlpHttpSpanExporter,
  OtlpTracer,
  type OutboundDnsLookupFn,
  type ResolvedIpRecord,
  SsrfErrorCode,
  sleepWithAbort,
  validateOutboundUrl,
} from '../src/index.ts'

const LOOPBACK_IPV4 = '127.0.0.1'
const PUBLIC_IPV4 = '93.184.216.34'
const METADATA_IPV4 = '169.254.169.254'
const PINNED_HOST_ALIAS = 'pinned-service.example.test'
const PINNED_TLS_HOST_ALIAS = 'pinned-tls-sni.example.test'
const REDIRECT_TARGET_ALIAS = 'cross-origin-target.example.test'
const DECIMAL_RADIX = 10

const HTTP_STATUS_OK = 200
const HTTP_STATUS_FOUND = 302
const HTTP_STATUS_SEE_OTHER = 303
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_GATEWAY_TIMEOUT = 504

const SMALL_MAX_BYTES = 128
const STREAM_CHUNK_BYTES = 64
const STREAM_EXCESS_CHUNKS = 6
const SHORT_SLEEP_MS = 25
const LONG_SLEEP_MS = 60_000
const ABORT_DELAY_MS = 15
const SHORT_TIMEOUT_MS = 60
const SERVER_HANG_MS = 5_000
const DEFAULT_MAX_REDIRECTS_PLUS_ONE = 4
const TEST_BACKOFF_BASE_MS = 100
const TEST_BACKOFF_MAX_MS = 1_000
const TEST_BACKOFF_FACTOR = 2
const TEST_BACKOFF_TRIPLE_FACTOR = 3
const TEST_JITTER_RATIO = 0.2
const HUGE_BACKOFF_ATTEMPT = 10_000

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UUID_TIMESTAMP_HEX_LEN_PART_1 = 8
const UUID_TIMESTAMP_HEX_START_PART_2 = 9
const UUID_TIMESTAMP_HEX_END_PART_2 = 13
const HEX_RADIX = 16
const HISTORICAL_TIMESTAMP_MS = 1_700_000_000_000
const WALL_BURST_COUNT = 1_000
const OVERFLOW_BURST_COUNT = 5_000
const DISABLED_FLUSH_INTERVAL_MS = 0
const COLLECTOR_ENDPOINT = 'http://127.0.0.1:4318'

interface StartedTestServer {
  readonly server: Server
  readonly port: number
  readonly close: () => Promise<void>
}

interface CapturedServerRequest {
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly body: string
}

const activeServers: StartedTestServer[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const entry = activeServers.pop()
    if (entry !== undefined) {
      await entry.close()
    }
  }
})

function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.closeAllConnections?.()
    server.close(() => resolveClose())
  })
}

function startLocalHttpServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<StartedTestServer> {
  return new Promise<StartedTestServer>((resolve, reject) => {
    const server = http.createServer(handler)
    server.once('error', reject)
    server.listen(0, LOOPBACK_IPV4, () => {
      const address = server.address() as AddressInfo
      const started: StartedTestServer = {
        server,
        port: address.port,
        close: () => closeHttpServer(server),
      }
      activeServers.push(started)
      resolve(started)
    })
  })
}

function serveSlowResponse(response: ServerResponse): void {
  const timer = setTimeout(() => {
    if (!response.destroyed) {
      response.writeHead(HTTP_STATUS_OK)
      response.end('late')
    }
  }, SERVER_HANG_MS)
  timer.unref?.()
  response.on('close', () => clearTimeout(timer))
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

function extractUuidV7TimestampMs(uuid: string): number {
  const timestampHex =
    uuid.slice(0, UUID_TIMESTAMP_HEX_LEN_PART_1) +
    uuid.slice(UUID_TIMESTAMP_HEX_START_PART_2, UUID_TIMESTAMP_HEX_END_PART_2)
  return Number.parseInt(timestampHex, HEX_RADIX)
}

function createStaticLookup(records: readonly ResolvedIpRecord[]): OutboundDnsLookupFn {
  return async () => records
}

async function expectSsrfErrorCode(
  operation: Promise<unknown>,
  expectedCode: SsrfErrorCode,
  expectedStatus?: number,
): Promise<ElysiaError> {
  try {
    await operation
    expect.unreachable(`Expected ElysiaError(${expectedCode}) to be thrown`)
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ElysiaError)
    const elysiaError = error as ElysiaError
    expect(elysiaError.code).toBe(expectedCode)
    if (expectedStatus !== undefined) {
      expect(elysiaError.httpStatus).toBe(expectedStatus)
    }
    return elysiaError
  }
}

describe('L0 SSRF IP and hostname classifiers', () => {
  it('blocks 20+ categories of private, loopback, CGNAT, metadata, obfuscated IPv4, IPv6, SIIT, NAT64, Teredo, and 6to4 IPs', () => {
    const blockedIps = [
      // IPv4 private / loopback / CGNAT / link-local / cloud metadata / TEST-NET / multicast / reserved
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '100.100.100.200',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.0.1',
      '192.168.255.254',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      // Obfuscated / deformed IPv4 literals (decimal integer, octal, hex, shorthand)
      '2130706433',
      '2852039166',
      '167772161',
      '134744072',
      '0177.0.0.1',
      '0251.0376.0251.0376',
      '012.0.0.1',
      '010.010.010.010',
      '0x7f000001',
      '0x7f.0x00.0x00.0x01',
      '0xa9fea9fe',
      '0x08080808',
      '127.1',
      '127.0.1',
      '10.1',
      // IPv6 loopback, unspecified, ULA, link-local, site-local, multicast, discard, doc
      '::',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'febf::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
      '100::1',
      '2001:db8::1',
      // IPv6 IPv4-compatible (::/96), IPv4-mapped (::ffff:0:0/96), SIIT (::ffff:0:0:0/96)
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:8.8.8.8',
      '::ffff:0:127.0.0.1',
      '::ffff:0:169.254.169.254',
      // NAT64 (64:ff9b::/96 & 64:ff9b:1::/48), Teredo (2001::/32), 6to4 (2002::/16)
      '64:ff9b::127.0.0.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b:1::1',
      '64:ff9b:1::127.0.0.1',
      '64:ff9b:1::93.184.216.34',
      '2001:0000::1',
      '2002:7f00:0001::1',
      '2002:a9fe:a9fe::1',
      // Malformed / empty (fail-closed)
      '',
      'not-an-ip',
      '1::2::3',
      '999.0.0.1',
      '08.0.0.1',
    ]

    for (const candidate of blockedIps) {
      expect(isPrivateOrReservedIp(candidate), `expected blocked: ${candidate}`).toBe(true)
    }

    const publicIps = [
      PUBLIC_IPV4,
      '1.1.1.1',
      '8.8.8.8',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888',
      '64:ff9b::93.184.216.34',
      '2002:5db8:d822::1',
    ]
    for (const candidate of publicIps) {
      expect(isPrivateOrReservedIp(candidate), `expected public: ${candidate}`).toBe(false)
    }
  })

  it('blocks localhost, internal/local/home.arpa suffixes, cloud metadata hostnames, and blocked IP literals', () => {
    const blockedHosts = [
      '',
      'localhost',
      'LOCALHOST.',
      'api.localhost',
      'localhost.localdomain',
      'ip6-localhost',
      'ip6-loopback',
      'printer.local',
      'db.internal',
      'router.home.arpa',
      'metadata',
      'metadata.google.internal',
      'metadata.goog',
      'metadata.azure.internal',
      'metadata.aws.internal',
      'instance-data',
      '127.0.0.1',
      '0177.0.0.1',
      '0x7f000001',
      '2130706433',
      '::1',
    ]
    for (const host of blockedHosts) {
      expect(isBlockedHostname(host), `expected blocked hostname: ${host}`).toBe(true)
    }

    expect(isBlockedHostname('example.com')).toBe(false)
    expect(isBlockedHostname('docs.elysia-ai.dev')).toBe(false)
    expect(isBlockedHostname(PUBLIC_IPV4)).toBe(false)
  })
})

describe('validateOutboundUrl policy, allowlist, loopback opt-in, and DNS validation', () => {
  it('enforces protocol allowlists, credentials rejection, control-char rejection, and host/suffix allowlists', async () => {
    const publicLookup = createStaticLookup([{ address: PUBLIC_IPV4, family: 4 }])

    await expectSsrfErrorCode(
      validateOutboundUrl('file:///etc/passwd', { lookupFn: publicLookup }),
      SsrfErrorCode.DISALLOWED_PROTOCOL,
      HTTP_STATUS_FORBIDDEN,
    )
    await expectSsrfErrorCode(
      validateOutboundUrl('http://example.com/a', {
        allowedProtocols: ['https:'],
        lookupFn: publicLookup,
      }),
      SsrfErrorCode.DISALLOWED_PROTOCOL,
    )
    await expectSsrfErrorCode(
      validateOutboundUrl('https://user:pass@example.com/secret', { lookupFn: publicLookup }),
      SsrfErrorCode.EMBEDDED_CREDENTIALS,
    )
    await expectSsrfErrorCode(
      validateOutboundUrl('https://example.com/path%00evil', { lookupFn: publicLookup }),
      SsrfErrorCode.INVALID_URL,
    )

    const exactOk = await validateOutboundUrl('https://api.example.com/v1', {
      allowedHosts: ['api.example.com'],
      lookupFn: publicLookup,
    })
    expect(exactOk.pinnedAddress).toBe(PUBLIC_IPV4)
    expect(exactOk.family).toBe(4)

    const suffixSubdomainOk = await validateOutboundUrl('https://cdn.example.com/a.png', {
      allowedHostSuffixes: ['.example.com'],
      lookupFn: publicLookup,
    })
    expect(suffixSubdomainOk.url.hostname).toBe('cdn.example.com')

    await expectSsrfErrorCode(
      validateOutboundUrl('https://example.com/apex', {
        allowedHostSuffixes: ['.example.com'],
        lookupFn: publicLookup,
      }),
      SsrfErrorCode.HOST_NOT_ALLOWLISTED,
    )

    const suffixApexOk = await validateOutboundUrl('https://example.com/apex', {
      allowedHostSuffixes: ['example.com'],
      lookupFn: publicLookup,
    })
    expect(suffixApexOk.pinnedAddress).toBe(PUBLIC_IPV4)

    await expectSsrfErrorCode(
      validateOutboundUrl('https://evilexample.com/spoof', {
        allowedHostSuffixes: ['example.com'],
        lookupFn: publicLookup,
      }),
      SsrfErrorCode.HOST_NOT_ALLOWLISTED,
    )
  })

  it('supports allowLoopback opt-in while continuing to block private RFC1918 and cloud metadata IPs', async () => {
    const loopbackLookup = createStaticLookup([{ address: LOOPBACK_IPV4, family: 4 }])

    await expectSsrfErrorCode(
      validateOutboundUrl('http://127.0.0.1:9880/tts'),
      SsrfErrorCode.BLOCKED_IP,
    )
    await expectSsrfErrorCode(
      validateOutboundUrl('http://localhost:9880/tts', { lookupFn: loopbackLookup }),
      SsrfErrorCode.BLOCKED_HOST,
    )

    const ipv4Loopback = await validateOutboundUrl('http://127.0.0.1:9880/tts', {
      allowLoopback: true,
    })
    expect(ipv4Loopback.pinnedAddress).toBe(LOOPBACK_IPV4)
    expect(ipv4Loopback.family).toBe(4)

    const ipv6Loopback = await validateOutboundUrl('http://[::1]:9880/tts', {
      allowLoopback: true,
    })
    expect(ipv6Loopback.pinnedAddress).toBe('::1')
    expect(ipv6Loopback.family).toBe(6)

    const localhostLoopback = await validateOutboundUrl('http://localhost:9880/tts', {
      allowLoopback: true,
      lookupFn: loopbackLookup,
    })
    expect(localhostLoopback.pinnedAddress).toBe(LOOPBACK_IPV4)

    // Private / metadata ranges must still be blocked even when allowLoopback is true.
    await expectSsrfErrorCode(
      validateOutboundUrl(`http://${METADATA_IPV4}/latest/meta-data/`, { allowLoopback: true }),
      SsrfErrorCode.BLOCKED_IP,
    )
    await expectSsrfErrorCode(
      validateOutboundUrl('http://10.0.0.1/internal', { allowLoopback: true }),
      SsrfErrorCode.BLOCKED_IP,
    )
    await expectSsrfErrorCode(
      validateOutboundUrl('http://metadata.google.internal/', { allowLoopback: true }),
      SsrfErrorCode.BLOCKED_HOST,
    )
    await expectSsrfErrorCode(
      validateOutboundUrl('http://localhost:9880/rebind', {
        allowLoopback: true,
        lookupFn: createStaticLookup([{ address: '10.0.0.5', family: 4 }]),
      }),
      SsrfErrorCode.BLOCKED_IP,
    )
  })

  it('rejects DNS responses containing any disallowed IP or empty record sets', async () => {
    await expectSsrfErrorCode(
      validateOutboundUrl('https://dual-record.example.com/', {
        lookupFn: createStaticLookup([
          { address: PUBLIC_IPV4, family: 4 },
          { address: METADATA_IPV4, family: 4 },
        ]),
      }),
      SsrfErrorCode.BLOCKED_IP,
    )

    await expectSsrfErrorCode(
      validateOutboundUrl('https://empty.example.com/', {
        lookupFn: createStaticLookup([]),
      }),
      SsrfErrorCode.DNS_FAILED,
    )

    await expectSsrfErrorCode(
      validateOutboundUrl('https://nxdomain.example.com/', {
        lookupFn: async () => {
          throw new Error('ENOTFOUND')
        },
      }),
      SsrfErrorCode.DNS_FAILED,
    )
  })
})

describe('fetchWithPinnedSsrfGuard against real local HTTP servers', () => {
  it('pins TCP connection to single DNS lookup, preserves Host header, and defeats DNS rebinding TOCTOU', async () => {
    const captured: CapturedServerRequest[] = []
    const server = await startLocalHttpServer((request, response) => {
      captured.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: '',
      })
      response.writeHead(HTTP_STATUS_OK, { 'content-type': 'text/plain' })
      response.end('pinned-ok')
    })

    let lookupCalls = 0
    const rebindingLookup: OutboundDnsLookupFn = async (hostname) => {
      lookupCalls += 1
      expect(hostname).toBe(PINNED_HOST_ALIAS)
      if (lookupCalls === 1) {
        return [{ address: LOOPBACK_IPV4, family: 4 }]
      }
      // A second lookup (if TOCTOU existed) would return cloud metadata IP.
      return [{ address: METADATA_IPV4, family: 4 }]
    }

    const result = await fetchWithPinnedSsrfGuard(
      `http://${PINNED_HOST_ALIAS}:${String(server.port)}/ping?v=1`,
      {
        allowLoopback: true,
        lookupFn: rebindingLookup,
      },
    )

    expect(lookupCalls).toBe(1)
    expect(result.status).toBe(HTTP_STATUS_OK)
    expect(Buffer.from(result.body).toString('utf8')).toBe('pinned-ok')
    expect(result.pinnedAddress).toBe(LOOPBACK_IPV4)
    expect(result.family).toBe(4)
    expect(result.redirectCount).toBe(0)
    expect(captured).toHaveLength(1)
    expect(captured[0]?.headers.host).toBe(`${PINNED_HOST_ALIAS}:${String(server.port)}`)
    expect(captured[0]?.url).toBe('/ping?v=1')
  })

  it('pins HTTPS socket via custom lookup and sends the original hostname as TLS SNI servername', async () => {
    let capturedClientHello: Buffer = Buffer.alloc(0)
    const rawTcpServer = net.createServer((socket) => {
      socket.once('data', (chunk: Buffer) => {
        capturedClientHello = chunk
        socket.destroy()
      })
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      rawTcpServer.once('error', rejectListen)
      rawTcpServer.listen(0, LOOPBACK_IPV4, () => resolveListen())
    })
    const tcpPort = (rawTcpServer.address() as AddressInfo).port

    try {
      await expectSsrfErrorCode(
        fetchWithPinnedSsrfGuard(`https://${PINNED_TLS_HOST_ALIAS}:${String(tcpPort)}/secure`, {
          allowLoopback: true,
          lookupFn: createStaticLookup([{ address: LOOPBACK_IPV4, family: 4 }]),
        }),
        SsrfErrorCode.TRANSPORT_ERROR,
      )
      expect(capturedClientHello.includes(Buffer.from(PINNED_TLS_HOST_ALIAS, 'ascii'))).toBe(true)
    } finally {
      await new Promise<void>((resolveClose) => rawTcpServer.close(() => resolveClose()))
    }
  })

  it('strips sensitive headers via safe allowlist on cross-origin redirect while keeping safe headers', async () => {
    const originARequests: CapturedServerRequest[] = []
    const originBRequests: CapturedServerRequest[] = []

    const serverB = await startLocalHttpServer((request, response) => {
      originBRequests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: '',
      })
      response.writeHead(HTTP_STATUS_OK, { 'content-type': 'application/json' })
      response.end('{"hop":"target"}')
    })

    const serverA = await startLocalHttpServer((request, response) => {
      originARequests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: '',
      })
      response.writeHead(HTTP_STATUS_FOUND, {
        location: `http://${REDIRECT_TARGET_ALIAS}:${String(serverB.port)}/final`,
      })
      response.end()
    })

    const lookupFn = createStaticLookup([{ address: LOOPBACK_IPV4, family: 4 }])
    const result = await fetchWithPinnedSsrfGuard(
      `http://${PINNED_HOST_ALIAS}:${String(serverA.port)}/start`,
      {
        allowLoopback: true,
        lookupFn,
        headers: {
          Authorization: 'Bearer super-secret-token',
          Cookie: 'sid=secret-session-cookie',
          'X-Api-Key': 'sk-secret-api-key',
          'X-Custom-Secret': 'must-be-stripped',
          'X-Trace-Tag': 'safe-custom-tag',
          Accept: 'application/json',
          'User-Agent': 'Elysia-SSRF-Test/1.0',
        },
        extraSafeRedirectHeaders: ['x-trace-tag', 'authorization'],
      },
    )

    expect(result.status).toBe(HTTP_STATUS_OK)
    expect(result.redirectCount).toBe(1)
    expect(result.finalUrl.hostname).toBe(REDIRECT_TARGET_ALIAS)

    expect(originARequests[0]?.headers.authorization).toBe('Bearer super-secret-token')
    expect(originARequests[0]?.headers.cookie).toBe('sid=secret-session-cookie')
    expect(originARequests[0]?.headers['x-api-key']).toBe('sk-secret-api-key')

    const targetHeaders = originBRequests[0]?.headers
    expect(targetHeaders?.authorization).toBeUndefined()
    expect(targetHeaders?.cookie).toBeUndefined()
    expect(targetHeaders?.['x-api-key']).toBeUndefined()
    expect(targetHeaders?.['x-custom-secret']).toBeUndefined()
    expect(targetHeaders?.accept).toBe('application/json')
    expect(targetHeaders?.['user-agent']).toBe('Elysia-SSRF-Test/1.0')
    expect(targetHeaders?.['x-trace-tag']).toBe('safe-custom-tag')
    expect(targetHeaders?.host).toBe(`${REDIRECT_TARGET_ALIAS}:${String(serverB.port)}`)
  })

  it('preserves headers on same-origin redirect, switches POST 303 to GET, and blocks SSRF/excessive redirects', async () => {
    const received: CapturedServerRequest[] = []
    const server = await startLocalHttpServer(async (request, response) => {
      const body = await readRequestBody(request)
      received.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
      })
      if (request.url === '/post-start') {
        response.writeHead(HTTP_STATUS_SEE_OTHER, { location: '/after-post' })
        response.end()
        return
      }
      if (request.url === '/to-metadata') {
        response.writeHead(HTTP_STATUS_FOUND, {
          location: `http://${METADATA_IPV4}/latest/meta-data/`,
        })
        response.end()
        return
      }
      if (request.url?.startsWith('/loop/')) {
        const nextHop = Number.parseInt(request.url.slice('/loop/'.length), DECIMAL_RADIX) + 1
        response.writeHead(HTTP_STATUS_FOUND, { location: `/loop/${String(nextHop)}` })
        response.end()
        return
      }
      response.writeHead(HTTP_STATUS_OK, { 'content-type': 'text/plain' })
      response.end('done')
    })

    const baseUrl = `http://${LOOPBACK_IPV4}:${String(server.port)}`
    const postRedirect = await fetchWithPinnedSsrfGuard(`${baseUrl}/post-start`, {
      allowLoopback: true,
      method: 'POST',
      headers: { Authorization: 'Bearer same-origin-ok', 'Content-Type': 'application/json' },
      body: '{"x":1}',
    })
    expect(postRedirect.redirectCount).toBe(1)
    expect(received[1]?.method).toBe('GET')
    expect(received[1]?.body).toBe('')
    expect(received[1]?.headers.authorization).toBe('Bearer same-origin-ok')
    expect(received[1]?.headers['content-type']).toBeUndefined()

    await expectSsrfErrorCode(
      fetchWithPinnedSsrfGuard(`${baseUrl}/to-metadata`, { allowLoopback: true }),
      SsrfErrorCode.BLOCKED_IP,
      HTTP_STATUS_FORBIDDEN,
    )

    await expectSsrfErrorCode(
      fetchWithPinnedSsrfGuard(`${baseUrl}/loop/0`, { allowLoopback: true }),
      SsrfErrorCode.TOO_MANY_REDIRECTS,
    )
    expect(received.filter((item) => item.url.startsWith('/loop/'))).toHaveLength(
      DEFAULT_MAX_REDIRECTS_PLUS_ONE,
    )
  })

  it('enforces maxResponseBytes on both declared Content-Length and chunked streams, and enforces timeoutMs', async () => {
    const server = await startLocalHttpServer((request, response) => {
      if (request.url === '/chunked-large') {
        response.writeHead(HTTP_STATUS_OK, { 'content-type': 'application/octet-stream' })
        for (let index = 0; index < STREAM_EXCESS_CHUNKS; index += 1) {
          response.write(Buffer.alloc(STREAM_CHUNK_BYTES, index))
        }
        response.end()
        return
      }
      if (request.url === '/declared-large') {
        const oversized = Buffer.alloc(SMALL_MAX_BYTES + 1, 1)
        response.writeHead(HTTP_STATUS_OK, { 'content-length': String(oversized.byteLength) })
        response.end(oversized)
        return
      }
      if (request.url === '/slow') {
        serveSlowResponse(response)
        return
      }
      response.writeHead(HTTP_STATUS_OK)
      response.end(Buffer.alloc(SMALL_MAX_BYTES, 1))
    })

    const baseUrl = `http://${LOOPBACK_IPV4}:${String(server.port)}`
    const exactOk = await fetchWithPinnedSsrfGuard(`${baseUrl}/exact`, {
      allowLoopback: true,
      maxResponseBytes: SMALL_MAX_BYTES,
    })
    expect(exactOk.body.byteLength).toBe(SMALL_MAX_BYTES)

    await expectSsrfErrorCode(
      fetchWithPinnedSsrfGuard(`${baseUrl}/chunked-large`, {
        allowLoopback: true,
        maxResponseBytes: SMALL_MAX_BYTES,
      }),
      SsrfErrorCode.RESPONSE_TOO_LARGE,
      HTTP_STATUS_PAYLOAD_TOO_LARGE,
    )

    await expectSsrfErrorCode(
      fetchWithPinnedSsrfGuard(`${baseUrl}/declared-large`, {
        allowLoopback: true,
        maxResponseBytes: SMALL_MAX_BYTES,
      }),
      SsrfErrorCode.RESPONSE_TOO_LARGE,
      HTTP_STATUS_PAYLOAD_TOO_LARGE,
    )

    await expectSsrfErrorCode(
      fetchWithPinnedSsrfGuard(`${baseUrl}/slow`, {
        allowLoopback: true,
        timeoutMs: SHORT_TIMEOUT_MS,
      }),
      SsrfErrorCode.REQUEST_TIMEOUT,
      HTTP_STATUS_GATEWAY_TIMEOUT,
    )

    await expect(
      fetchWithPinnedSsrfGuard(`${baseUrl}/exact`, { allowLoopback: true, maxRedirects: -1 }),
    ).rejects.toThrow(RangeError)
    await expect(
      fetchWithPinnedSsrfGuard(`${baseUrl}/exact`, { allowLoopback: true, timeoutMs: 0 }),
    ).rejects.toThrow(RangeError)
  })

  it('falls back across pre-validated dual-stack addresses ([::1 refused, 127.0.0.1 listening]) with a single DNS lookup', async () => {
    const server = await startLocalHttpServer((_req, res) => {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'text/plain' })
      res.end('dual-stack-ok')
    })

    let lookupCalls = 0
    const response = await fetchWithPinnedSsrfGuard(
      `http://localhost:${String(server.port)}/dual`,
      {
        allowLoopback: true,
        lookupFn: async () => {
          lookupCalls += 1
          return [
            { address: '::1', family: 6 },
            { address: LOOPBACK_IPV4, family: 4 },
          ]
        },
      },
    )

    expect(lookupCalls).toBe(1)
    expect(response.status).toBe(HTTP_STATUS_OK)
    expect(Buffer.from(response.body).toString('utf8')).toBe('dual-stack-ok')
    expect(response.pinnedAddress).toBe(LOOPBACK_IPV4)
    expect(response.family).toBe(4)
    expect(response.isTruncated).toBe(false)
  })

  it('supports graceful response truncation when truncateOnMaxBytes is enabled', async () => {
    const server = await startLocalHttpServer((_req, res) => {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'text/plain', 'Content-Length': '64' })
      res.end('0123456789abcdef'.repeat(4))
    })

    const truncated = await fetchWithPinnedSsrfGuard(
      `http://${LOOPBACK_IPV4}:${String(server.port)}/large`,
      {
        allowLoopback: true,
        maxResponseBytes: 16,
        truncateOnMaxBytes: true,
      },
    )

    expect(truncated.status).toBe(HTTP_STATUS_OK)
    expect(truncated.isTruncated).toBe(true)
    expect(truncated.body.byteLength).toBe(16)
    expect(Buffer.from(truncated.body).toString('utf8')).toBe('0123456789abcdef')
  })
})

describe('L0 shared primitives: timing-safe compare, async sleep/backoff, UUIDv7, and OTLP exports', () => {
  it('compares strings in constant time across equal, unequal, empty, different-length, and Unicode inputs', () => {
    expect(isTimingSafeStringEqual('', '')).toBe(true)
    expect(isTimingSafeStringEqual('secret-token-123', 'secret-token-123')).toBe(true)
    expect(isTimingSafeStringEqual('爱莉希雅-elysia-✨', '爱莉希雅-elysia-✨')).toBe(true)

    expect(isTimingSafeStringEqual('secret-token-123', 'secret-token-124')).toBe(false)
    expect(isTimingSafeStringEqual('short', 'much-longer-secret-string')).toBe(false)
    expect(isTimingSafeStringEqual('', 'non-empty')).toBe(false)
    expect(isTimingSafeStringEqual('Token', 'token')).toBe(false)
  })

  it('supports abortable sleeping with immediate pre-abort, mid-sleep cancellation, and zero-delay fast paths', async () => {
    await expect(sleepWithAbort(0)).resolves.toBeUndefined()
    await expect(sleepWithAbort(-10)).resolves.toBeUndefined()
    await expect(sleepWithAbort(SHORT_SLEEP_MS)).resolves.toBeUndefined()

    const preAborted = new AbortController()
    const preReason = new Error('pre-aborted-reason')
    preAborted.abort(preReason)
    await expect(sleepWithAbort(0, preAborted.signal)).rejects.toBe(preReason)

    const liveController = new AbortController()
    const liveReason = new Error('cancelled-mid-sleep')
    const abortTimer = setTimeout(() => liveController.abort(liveReason), ABORT_DELAY_MS)
    try {
      await expect(sleepWithAbort(LONG_SLEEP_MS, liveController.signal)).rejects.toBe(liveReason)
    } finally {
      clearTimeout(abortTimer)
    }
  })

  it('computes bounded exponential backoff with custom factor, overflow protection, and symmetric jitter', () => {
    const noJitter = {
      baseMs: TEST_BACKOFF_BASE_MS,
      maxMs: TEST_BACKOFF_MAX_MS,
      factor: TEST_BACKOFF_FACTOR,
      jitterRatio: 0,
    }
    expect(computeExponentialBackoffMs(-5, noJitter)).toBe(100)
    expect(computeExponentialBackoffMs(0, noJitter)).toBe(100)
    expect(computeExponentialBackoffMs(1, noJitter)).toBe(200)
    expect(computeExponentialBackoffMs(2, noJitter)).toBe(400)
    expect(computeExponentialBackoffMs(3, noJitter)).toBe(800)
    expect(computeExponentialBackoffMs(4, noJitter)).toBe(1_000)
    expect(computeExponentialBackoffMs(HUGE_BACKOFF_ATTEMPT, noJitter)).toBe(1_000)

    expect(
      computeExponentialBackoffMs(2, {
        baseMs: TEST_BACKOFF_BASE_MS,
        maxMs: TEST_BACKOFF_MAX_MS,
        factor: TEST_BACKOFF_TRIPLE_FACTOR,
        jitterRatio: 0,
      }),
    ).toBe(900)

    // Symmetric ±20% jitter around 400ms -> [320, 400, 480].
    expect(
      computeExponentialBackoffMs(2, {
        ...noJitter,
        jitterRatio: TEST_JITTER_RATIO,
        random: () => 0,
      }),
    ).toBe(320)
    expect(
      computeExponentialBackoffMs(2, {
        ...noJitter,
        jitterRatio: TEST_JITTER_RATIO,
        random: () => 0.5,
      }),
    ).toBe(400)
    expect(
      computeExponentialBackoffMs(2, {
        ...noJitter,
        jitterRatio: TEST_JITTER_RATIO,
        random: () => 1,
      }),
    ).toBe(480)

    // At the maxMs cap (1000ms), symmetric jitter stays within [800, 1000].
    expect(
      computeExponentialBackoffMs(10, {
        ...noJitter,
        jitterRatio: TEST_JITTER_RATIO,
        random: () => 0,
      }),
    ).toBe(800)
    expect(
      computeExponentialBackoffMs(10, {
        ...noJitter,
        jitterRatio: TEST_JITTER_RATIO,
        random: () => 1,
      }),
    ).toBe(1_000)
  })

  it('generates RFC 9562 strictly monotonic UUIDv7 identifiers across wall bursts, same-ms overflow, and historical timestamps', () => {
    const wallIds: string[] = []
    for (let index = 0; index < WALL_BURST_COUNT; index += 1) {
      const id = generateUuidV7()
      expect(id).toMatch(UUID_V7_PATTERN)
      if (index > 0) {
        expect(id > (wallIds[index - 1] ?? '')).toBe(true)
      }
      wallIds.push(id)
    }

    // Explicit historical timestamp preserves requested epoch even after wall-clock calls
    // and stays strictly monotonic across > 4,096 calls overflowing the 12-bit sub-ms counter.
    const sameMsIds: string[] = []
    for (let index = 0; index < OVERFLOW_BURST_COUNT; index += 1) {
      const id = generateUuidV7(HISTORICAL_TIMESTAMP_MS)
      expect(id).toMatch(UUID_V7_PATTERN)
      if (index > 0) {
        expect(id > (sameMsIds[index - 1] ?? '')).toBe(true)
      }
      sameMsIds.push(id)
    }
    expect(extractUuidV7TimestampMs(sameMsIds[0] ?? '')).toBe(HISTORICAL_TIMESTAMP_MS)
    expect(extractUuidV7TimestampMs(sameMsIds[sameMsIds.length - 1] ?? '')).toBeGreaterThanOrEqual(
      HISTORICAL_TIMESTAMP_MS + 1,
    )

    expect(() => generateUuidV7(Number.NaN)).toThrow(RangeError)
    expect(() => generateUuidV7(Number.POSITIVE_INFINITY)).toThrow(RangeError)
  })

  it('re-exports OTLP bridge symbols and W3C helpers from packages/kernel/src/index.ts while preserving createOtelBridge', async () => {
    const traceId = generateW3cTraceId()
    const spanId = generateW3cSpanId()
    expect(isValidW3cTraceId(traceId)).toBe(true)
    expect(isValidW3cSpanId(spanId)).toBe(true)

    const exportedUrls: string[] = []
    const bridge = createOtlpOtelBridge({
      otlpEndpoint: COLLECTOR_ENDPOINT,
      flushIntervalMs: DISABLED_FLUSH_INTERVAL_MS,
      fetchFn: async (url) => {
        exportedUrls.push(url)
        return { ok: true, status: HTTP_STATUS_OK }
      },
    })
    expect(bridge.isEnabled).toBe(true)
    expect(bridge.tracer).toBeInstanceOf(OtlpTracer)
    bridge.tracer.withSpan('kernel.index.export.check', () => 'ok')
    await bridge.shutdown()
    expect(exportedUrls).toEqual([`${COLLECTOR_ENDPOINT}/v1/traces`])

    const directExporter = new OtlpHttpSpanExporter({
      otlpEndpoint: COLLECTOR_ENDPOINT,
      flushIntervalMs: DISABLED_FLUSH_INTERVAL_MS,
      fetchFn: async () => ({ ok: true, status: HTTP_STATUS_OK }),
    })
    expect(directExporter.tracesUrl).toBe(`${COLLECTOR_ENDPOINT}/v1/traces`)
    await directExporter.shutdown()

    const noopBridge = createOtelBridge()
    expect(noopBridge.isEnabled).toBe(false)
  })
})
